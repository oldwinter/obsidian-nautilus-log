/**
 * Agent CLI argv hardening helpers.
 *
 * Prompts and resume answers are passed as positional argv tokens. A token whose first
 * non-whitespace characters form an option (for example `--version` or
 * `--dangerously-skip-permissions`) would otherwise be parsed as a CLI flag by the target
 * agent. These helpers neutralize that option-injection surface without changing the prompt
 * text a user actually reads back in the Agent.
 */

const LEADING_OPTION_TOKEN = /^[ \t]*--?[A-Za-z][\w-]*(?:[= \t\r\n]|$)/;

/** Flags that grant an agent blanket permission/approval bypass. */
export const AGENT_PERMISSION_BYPASS_FLAGS: readonly string[] = Object.freeze([
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--bypass-permissions",
  "--skip-permissions",
  "--yolo",
  "--full-auto",
  "--allow-all",
  "--allow-all-tools",
  "--allow-all-paths",
  "--no-confirm",
  "--dangerously-allow-all",
]);

const PERMISSION_BYPASS_FLAG_SET = new Set(AGENT_PERMISSION_BYPASS_FLAGS);

const APPROVAL_MODE_FLAG = "--approval-mode";
const PERMISSION_MODE_FLAG = "--permission-mode";

/**
 * Neutralizes a positional prompt that starts with a flag-like token by prefixing a single
 * space, which makes every mainstream argv parser treat it as positional text while keeping
 * the rest of the prompt byte-for-byte intact.
 */
export function neutralizeLeadingDashOption(prompt: string): string {
  return LEADING_OPTION_TOKEN.test(prompt) ? ` ${prompt}` : prompt;
}

function lineTokens(line: string): readonly string[] {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("-")) return Object.freeze([]);
  return Object.freeze(trimmed.split(/[ \t]+/).filter((token) => token.length > 0));
}

function matchPermissionBypassToken(token: string, nextToken?: string): string | undefined {
  if (!token.startsWith("-")) return undefined;
  const equalsIndex = token.indexOf("=");
  const flag = (equalsIndex >= 0 ? token.slice(0, equalsIndex) : token).toLowerCase();
  const inlineValue = equalsIndex >= 0 ? token.slice(equalsIndex + 1) : undefined;
  if (PERMISSION_BYPASS_FLAG_SET.has(flag)) return token;
  if (flag === APPROVAL_MODE_FLAG && (inlineValue ?? nextToken)?.toLowerCase() === "never") {
    return token;
  }
  if (
    flag === PERMISSION_MODE_FLAG
    && (inlineValue ?? nextToken)?.toLowerCase() === "bypasspermissions"
  ) {
    return token;
  }
  return undefined;
}

/**
 * Returns the first permission-bypass flag found at the start of a prompt line (after joining
 * backslash line continuations), if any.
 * Flags may appear as `--flag`, `--flag=value`, or `--approval-mode never`.
 */
export function findAgentPermissionBypassFlag(prompt: string): string | undefined {
  const joined = prompt.replace(/\\[ \t]*\r?\n[ \t]*/g, " ");
  for (const rawLine of joined.split(/\r?\n/)) {
    const tokens = lineTokens(rawLine);
    const first = tokens[0];
    if (!first) continue;
    const hit = matchPermissionBypassToken(first, tokens[1]);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Scans a non-prompt CLI argv array for injected permission-bypass flags (e.g. via crafted
 * `resumeSessionId` or `model` values).
 */
export function findAgentPermissionBypassFlagInArgs(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const hit = matchPermissionBypassToken(args[i]!, args[i + 1]);
    if (hit) return hit;
  }
  return undefined;
}
