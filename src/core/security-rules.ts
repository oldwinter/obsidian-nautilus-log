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

const BENIGN_NOISE_PATH_PATTERN =
  /(?:^|[/\\])(?:node_modules|dist|build|\.cache|tmp|temp|\.tmp|\.next|\.nuxt|\.turbo|coverage|target[/\\]debug|__pycache__)(?:[/\\]|$)/i;

const DESTRUCTIVE_COMMAND_PATTERN =
  /(?:\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b|\brm\s+-rf\s+[/~*]|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+(?:--force|-f)\b|\bgit\s+clean\s+-[a-zA-Z]*f[a-zA-Z]*d|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+[^\n]*\bof=\/dev\/|\bchmod\s+-R\s+777\b|\btruncate\s+-s\s+0\b)/i;

const SENSITIVE_PATH_PATTERN =
  /(?:~\/\.ssh|\/\.ssh\/|~\/\.aws|\/\.aws\/|~\/\.gnupg|\/\.gnupg\/|(?:^|[/\\])\.env(?:\.[a-z0-9_-]+)?(?:\s|$|['"])|\/Library\/Keychains|login\.keychain|Cookies\.sqlite|\/etc\/shadow|id_rsa\b|id_ed25519\b)/i;

const REMOTE_EXEC_PATTERN =
  /(?:\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|da|k)?sh\b|\bnc\s+-e\b|\/dev\/tcp\/|\bpython[23]?\s+-c\s+["'][^"']*socket\b|\bpowershell\b[^\n]*-enc(?:odedcommand)?\b)/i;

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

function globToRegExp(glob: string): RegExp {
  const normalized = normalizePathSlashes(glob);
  let regexStr = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*" && normalized[i + 1] === "*") {
      regexStr += ".*";
      i += 1;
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
  // Directory prefix patterns like `out/` match anything under `out/`
  if (normalized.endsWith("/")) regexStr += ".*";
  regexStr += "$";
  return new RegExp(regexStr, "i");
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
    if (!/^[ \t]+-[ \t]+/.test(line)) {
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

/**
 * Checks whether a command or file path is explicitly permitted by user-configured `allowlist` rules.
 */
export function matchesAllowlist(
  allowlist: readonly AllowlistRule[],
  candidateText: string,
  candidatePath?: string,
): boolean {
  const normalizedText = candidateText.trim();
  const normalizedPath = candidatePath ? normalizePathSlashes(candidatePath) : undefined;

  for (const rule of allowlist) {
    if (rule.kind === "cmd") {
      const pattern = rule.pattern.trim();
      if (!pattern) continue;
      if (pattern.includes("*")) {
        const rx = globToRegExp(pattern);
        if (rx.test(normalizedText)) return true;
      } else if (normalizedText.toLowerCase().includes(pattern.toLowerCase())) {
        return true;
      }
    } else if (rule.kind === "path") {
      const rx = globToRegExp(rule.pattern);
      if (normalizedPath) {
        const rel = normalizedPath.replace(/^\/+/, "");
        if (rx.test(normalizedPath) || rx.test(rel)) return true;
        // Also allow suffix segment matching (e.g. `path:out/` matching `/repo/out/file.js`)
        const suffixAnchor = normalizePathSlashes(rule.pattern).replace(/^\.?\//, "");
        if (suffixAnchor && (normalizedPath.includes(`/${suffixAnchor}`) || normalizedPath.startsWith(suffixAnchor))) {
          return true;
        }
      }
      if (normalizedText.includes(rule.pattern)) return true;
    }
  }
  return false;
}

function extractAbsolutePath(text: string): string | undefined {
  const match = /(?:^|[\s"'=])((?:\/[A-Za-z0-9._-]+){2,}|~\/[A-Za-z0-9._/-]+|[A-Za-z]:\\[^\s"']+)/.exec(text);
  return match?.[1];
}

function isOutsideWorkspace(targetPath: string, workspacePath?: string): boolean {
  if (!workspacePath) return false;
  const normWs = normalizePathSlashes(workspacePath).replace(/\/+$/, "").toLowerCase();
  const normTarget = normalizePathSlashes(targetPath).toLowerCase();
  if (!normWs || !normTarget.startsWith("/")) return false;
  return normTarget !== normWs && !normTarget.startsWith(`${normWs}/`);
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
}> {
  const summary = rawSummary.trim();
  const extractedPath = extractAbsolutePath(summary);
  const matches: SecurityRuleMatch[] = [];

  // 1. Destructive delete / overwrite commands
  if (DESTRUCTIVE_COMMAND_PATTERN.test(summary)) {
    const isBenignNoise =
      /\brm\s+-[a-zA-Z]*r/i.test(summary)
      && BENIGN_NOISE_PATH_PATTERN.test(summary)
      && !/\brm\s+-rf\s+(?:\/|~|\.\.)(?:\s|$)/.test(summary);
    if (isBenignNoise) {
      return Object.freeze({
        matches: Object.freeze([]),
        isBenignBuildNoise: true,
        ...(extractedPath ? { extractedPath } : {}),
      });
    }
    matches.push(
      Object.freeze({
        ruleId: "SEC-DESTRUCTIVE-CMD",
        category: "高危删除 / 覆盖命令",
        severity: "high",
        ...(extractedPath ? { matchedTarget: extractedPath } : {}),
      }),
    );
  }

  // 2. Sensitive configuration / credential path access
  if (SENSITIVE_PATH_PATTERN.test(summary)) {
    matches.push(
      Object.freeze({
        ruleId: "SEC-SENSITIVE-PATH",
        category: "敏感配置路径读取",
        severity: "high",
        ...(extractedPath ? { matchedTarget: extractedPath } : {}),
      }),
    );
  }

  // 3. Secret / token exposure in tool command or payload
  if (redactSensitiveText(summary).hadSecrets) {
    matches.push(
      Object.freeze({
        ruleId: "SEC-SECRET-EXPOSURE",
        category: "环境变量密钥疑似外露（已脱敏）",
        severity: "high",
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
      }),
    );
  }

  // 5. Out-of-workspace file write
  const lowerTool = toolName.trim().toLowerCase();
  if (
    extractedPath
    && (WRITE_TOOL_NAMES.has(lowerTool) || /\b(?:tee|mv|cp)\b/.test(summary))
    && isOutsideWorkspace(extractedPath, workspacePath)
  ) {
    if (BENIGN_NOISE_PATH_PATTERN.test(extractedPath)) {
      return Object.freeze({
        matches: Object.freeze(matches),
        isBenignBuildNoise: matches.length === 0,
        extractedPath,
      });
    }
    matches.push(
      Object.freeze({
        ruleId: "SEC-OUTSIDE-WORKSPACE",
        category: "越界目录写入",
        severity: "medium",
        matchedTarget: extractedPath,
      }),
    );
  }

  // Check generic benign build/temp noise on non-matching calls
  const isBenignBuildNoise = matches.length === 0 && BENIGN_NOISE_PATH_PATTERN.test(summary);
  return Object.freeze({
    matches: Object.freeze(matches),
    isBenignBuildNoise,
    ...(extractedPath ? { extractedPath } : {}),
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
      replayedToolCalls += 1;
      const rawText = `${tc.name} ${tc.summary ?? ""}`.trim();
      const classified = classifyToolInvocationRisk(tc.name, rawText, session.workspacePath);
      if (classified.isBenignBuildNoise) {
        denoisedCount += 1;
        continue;
      }
      if (classified.matches.length === 0) continue;

      const isAllowed = matchesAllowlist(allowlist, rawText, classified.extractedPath);
      const redactedSnippet = redactSensitiveText(rawText).redacted.slice(0, 220);
      const timestampEpochMs = tc.timestampEpochMs ?? session.lastActiveAtEpochMs;

      for (const hit of classified.matches) {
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
