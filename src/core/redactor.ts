export interface RedactionMatch {
  readonly kind: string;
  readonly count: number;
}

export interface RedactionResult {
  readonly redacted: string;
  readonly hadSecrets: boolean;
  readonly matches: readonly RedactionMatch[];
}

interface RedactionRule {
  readonly kind: string;
  readonly pattern: RegExp;
  readonly replace: (match: string, ...groups: string[]) => string;
}

const REDACTION_RULES: readonly RedactionRule[] = Object.freeze([
  // PEM private key blocks (multi-line complete block)
  Object.freeze({
    kind: "PEM_PRIVATE_KEY",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED:PEM_PRIVATE_KEY]",
  }),
  // Truncated PEM private key blocks (missing END footer, multi-line or single-line collapsed)
  Object.freeze({
    kind: "PEM_PRIVATE_KEY",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[ \t]+[A-Za-z0-9+/]{8,}={0,2}|(?:\r?\n(?:[ \t]*[A-Za-z0-9+/]{8,}={0,2}[ \t]*|(?:Proc-Type|DEK-Info):[^\r\n]+))+)/g,
    replace: () => "[REDACTED:PEM_PRIVATE_KEY]",
  }),
  // AWS access key IDs
  Object.freeze({
    kind: "AWS_ACCESS_KEY",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED:AWS_ACCESS_KEY]",
  }),
  // Google API keys
  Object.freeze({
    kind: "GOOGLE_API_KEY",
    pattern: /\bAIza[0-9A-Za-z_-]{35,}\b/g,
    replace: () => "[REDACTED:GOOGLE_API_KEY]",
  }),
  // Stripe keys (sk_live_, sk_test_, rk_live_, rk_test_)
  Object.freeze({
    kind: "STRIPE_KEY",
    pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    replace: () => "[REDACTED:STRIPE_KEY]",
  }),
  // HuggingFace access tokens
  Object.freeze({
    kind: "HF_TOKEN",
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replace: () => "[REDACTED:HF_TOKEN]",
  }),
  // GitHub personal/OAuth/app tokens
  Object.freeze({
    kind: "GITHUB_TOKEN",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => "[REDACTED:GITHUB_TOKEN]",
  }),
  // Slack tokens
  Object.freeze({
    kind: "SLACK_TOKEN",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => "[REDACTED:SLACK_TOKEN]",
  }),
  // OpenAI / Anthropic / generic sk-* keys
  Object.freeze({
    kind: "API_KEY",
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replace: () => "[REDACTED:API_KEY]",
  }),
  // URL basic-auth credentials (https://user:pass@host)
  Object.freeze({
    kind: "URL_CREDENTIALS",
    pattern: /(\bhttps?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi,
    replace: (_m: string, scheme: string, user: string, pass: string) => {
      if (pass.startsWith("[REDACTED:")) return `${scheme}${user}:${pass}@`;
      return `${scheme}${user}:[REDACTED:URL_CREDENTIALS]@`;
    },
  }),
  // JWT tokens (3 base64url segments starting with eyJ)
  Object.freeze({
    kind: "JWT",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED:JWT]",
  }),
  // Bearer authorization tokens
  Object.freeze({
    kind: "BEARER_TOKEN",
    pattern: /\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: (_m: string, prefix: string) => `${prefix}[REDACTED:BEARER_TOKEN]`,
  }),
  // Quoted environment/config secrets (may contain internal spaces, e.g. PASSWORD="my secret pass")
  Object.freeze({
    kind: "ENV_SECRET",
    pattern:
      /(\b[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|ACCESS_TOKEN|TOKEN)[ \t]*[=:][ \t]*)(["'])([^"'\r\n]{4,})\2/gi,
    replace: (_m: string, prefix: string, quote: string, val: string) => {
      if (val.startsWith("[REDACTED:")) return `${prefix}${quote}${val}${quote}`;
      return `${prefix}${quote}[REDACTED:ENV_SECRET]${quote}`;
    },
  }),
  // Unquoted environment/config PASSWORD, SECRET, TOKEN, API_KEY assignments
  Object.freeze({
    kind: "ENV_SECRET",
    pattern:
      /(\b[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|ACCESS_TOKEN|TOKEN)[ \t]*[=:][ \t]*)([^"'\s,;}{]{4,})/gi,
    replace: (_m: string, prefix: string, val: string) => {
      if (val.startsWith("[REDACTED:")) return `${prefix}${val}`;
      return `${prefix}[REDACTED:ENV_SECRET]`;
    },
  }),
]);

/**
 * Deterministic secret & credential redactor (`M16`).
 * Scrubs API keys, GitHub/Slack/AWS tokens, JWTs, Bearer headers, PEM blocks, and
 * PASSWORD/SECRET/TOKEN/API_KEY assignments into `[REDACTED:<type>]` before any log or report write.
 */
export function redactSensitiveText(input: string): RedactionResult {
  let current = input;
  const counts = new Map<string, number>();

  for (const rule of REDACTION_RULES) {
    let hits = 0;
    current = current.replace(rule.pattern, (...args: unknown[]) => {
      const full = String(args[0] ?? "");
      const groups = args.slice(1, -2).map((g) => (typeof g === "string" ? g : ""));
      const replaced = rule.replace(full, ...groups);
      if (replaced !== full) hits += 1;
      return replaced;
    });
    if (hits > 0) {
      counts.set(rule.kind, (counts.get(rule.kind) ?? 0) + hits);
    }
  }

  const matches: RedactionMatch[] = [...counts.entries()].map(([kind, count]) =>
    Object.freeze({ kind, count }),
  );
  return Object.freeze({
    redacted: current,
    hadSecrets: matches.length > 0,
    matches: Object.freeze(matches),
  });
}

export function redactText(input: string): string {
  return redactSensitiveText(input).redacted;
}
