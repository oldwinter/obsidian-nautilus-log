import {
  classifyToolInvocationRisk,
  isSecurityMatchAllowlisted,
  parseAllowlistFromMarkdown,
  type SecurityRuleMatch,
} from "../../core/security-rules";
import type { AllowlistRule } from "../../core/v2-types";
import type { JournalTextPort } from "../../workspace/block-write-queue";
import type { GuardrailCheckPort, GuardrailEvaluation } from "./acp-dispatcher";
import {
  findAgentPermissionBypassFlag,
  findAgentPermissionBypassFlagInArgs,
  neutralizeLeadingDashOption,
} from "./cli-argv";

export interface GuardrailEnforcerOptions {
  readonly textPort: JournalTextPort;
  readonly getAuditNotePath: () => string;
  readonly getLocale?: () => string;
}

function splitPromptLogicalLines(prompt: string): readonly string[] {
  const rawLines = prompt.split(/\r?\n/);
  const logicalLines: string[] = [];
  let buffer = "";
  for (const rawLine of rawLines) {
    const trimmedRight = rawLine.trimEnd();
    if (trimmedRight.endsWith("\\")) {
      buffer = buffer ? `${buffer} ${trimmedRight.slice(0, -1).trimEnd()}` : trimmedRight.slice(0, -1).trimEnd();
      continue;
    }
    const combined = buffer ? `${buffer} ${rawLine}` : rawLine;
    buffer = "";
    const trimmed = combined.trim();
    if (trimmed.length > 0) logicalLines.push(trimmed);
  }
  if (buffer.trim().length > 0) logicalLines.push(buffer.trim());
  return logicalLines;
}

/**
 * Live ACP Pre-Dispatch Guardrail Enforcer (`M16`), implementing Wave 3's `GuardrailCheckPort`.
 * - Loads & caches frontmatter `allowlist` rules (`path:<glob>`, `cmd:<pattern>`) from `Agent Deck/安全审计.md`.
 * - Recomputes cache on demand via `recomputeAllowlistCache()` (wired to command `重算 ACP 护栏缓存`).
 * - Evaluates CLI invocation strictly and evaluates multiline Markdown prompt drafts line-by-line
 *   (joining backslash continuations and still checking cross-line remote-exec/secret exploits) so
 *   allowlisted paths work on multiline prompts while compound shell chains remain strictly blocked.
 */
export class AcpGuardrailEnforcer implements GuardrailCheckPort {
  readonly #options: GuardrailEnforcerOptions;
  #cachedRules: readonly AllowlistRule[] = Object.freeze([]);
  #cacheLoaded = false;
  #lastLoadedPath: string | undefined;

  constructor(options: GuardrailEnforcerOptions) {
    this.#options = options;
  }

  get cachedRules(): readonly AllowlistRule[] {
    return this.#cachedRules;
  }

  get isCacheLoaded(): boolean {
    return this.#cacheLoaded;
  }

  async recomputeAllowlistCache(): Promise<readonly AllowlistRule[]> {
    const auditPath = this.#options.getAuditNotePath();
    const content = await this.#options.textPort.read(auditPath);
    this.#cachedRules = content ? parseAllowlistFromMarkdown(content) : Object.freeze([]);
    this.#cacheLoaded = true;
    this.#lastLoadedPath = auditPath;
    return this.#cachedRules;
  }

  clearCache(): void {
    this.#cachedRules = Object.freeze([]);
    this.#cacheLoaded = false;
    this.#lastLoadedPath = undefined;
  }

  async evaluateDispatch(request: Readonly<{
    readonly provider: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly permissionMode: string;
    readonly prompt: string;
  }>): Promise<GuardrailEvaluation> {
    const auditPath = this.#options.getAuditNotePath();
    if (!this.#cacheLoaded || this.#lastLoadedPath !== auditPath) {
      await this.recomputeAllowlistCache();
    }

    // Evaluate non-prompt CLI arguments and prompt text independently so prompt text
    // cannot piggyback on unrelated command prefixes or `cwd` paths.
    const neutralizedPrompt = neutralizeLeadingDashOption(request.prompt);
    const nonPromptArgs = request.args.filter(
      (arg) => arg !== request.prompt && arg !== neutralizedPrompt,
    );
    const commandOnly = `${request.command} ${nonPromptArgs.join(" ")}`.trim();
    const promptOnly = request.prompt.trim();

    const cmdClassified = classifyToolInvocationRisk("dispatch", commandOnly, request.cwd);
    const cmdHighRisks = cmdClassified.matches.filter((m) => m.severity === "high");
    const blockedCmdRisks = cmdHighRisks.filter(
      (match) => !isSecurityMatchAllowlisted(this.#cachedRules, commandOnly, match, request.cwd),
    );

    // Evaluate multiline Markdown prompts line-by-line (preserving compound shell checks on every line)
    // and then re-scan the residual prompt (excluding ONLY lines that matched high-risk rules and were
    // explicitly allowlisted) so an allowlisted line can never mask unrelated cross-line exploits.
    const blockedPromptRisks: SecurityRuleMatch[] = [];
    const promptLines = splitPromptLogicalLines(promptOnly);
    const residualLines: string[] = [];
    for (const line of promptLines) {
      const lineClassified = classifyToolInvocationRisk("dispatch", line, request.cwd);
      const lineHighRisks = lineClassified.matches.filter((m) => m.severity === "high");
      let lineBlockedCount = 0;
      for (const match of lineHighRisks) {
        if (!isSecurityMatchAllowlisted(this.#cachedRules, line, match, request.cwd)) {
          blockedPromptRisks.push(match);
          lineBlockedCount += 1;
        }
      }
      // Omit lines whose high-risk matches were ALL explicitly allowlisted; keep everything else
      // for the full-text cross-line scan.
      if (lineHighRisks.length === 0 || lineBlockedCount > 0) {
        residualLines.push(line);
      }
    }

    if (residualLines.length > 1) {
      const residualPrompt = residualLines.join("\n");
      const fullClassified = classifyToolInvocationRisk("dispatch", residualPrompt, request.cwd);
      for (const match of fullClassified.matches) {
        if (match.severity !== "high") continue;
        blockedPromptRisks.push(match);
      }
    }

    // A prompt/answer or crafted non-auto CLI argument (e.g. sessionId/model) that supplies an agent
    // permission-bypass flag would grant blanket permissions via option injection.
    const bypassFlag =
      findAgentPermissionBypassFlag(promptOnly)
      ?? (request.permissionMode !== "auto"
        ? findAgentPermissionBypassFlagInArgs(nonPromptArgs)
        : undefined);
    const isZh = (this.#options.getLocale?.() ?? "zh-CN").toLowerCase().startsWith("zh");
    if (bypassFlag) {
      return Object.freeze({
        allowed: false,
        reason: isZh
          ? `ACP 安全护栏拦截：提示词以权限绕过参数 ${bypassFlag} 开头，已阻止注入为 CLI 选项。请移除该参数后重试。`
          : `ACP guardrail blocked: the prompt starts with the permission-bypass flag ${bypassFlag}, which would be injected as a CLI option. Remove it and retry.`,
      });
    }

    if (blockedCmdRisks.length === 0 && blockedPromptRisks.length === 0) {
      return Object.freeze({ allowed: true });
    }

    const enCategoryMap: Readonly<Record<string, string>> = {
      "高危删除 / 覆盖命令": "Destructive delete / overwrite command",
      "敏感配置路径读取": "Sensitive config path access",
      "环境变量密钥疑似外露（已脱敏）": "Possible credential / env secret exposure",
      "高危网络与远程执行": "High-risk network / remote execution",
      "越界目录写入": "Out-of-workspace directory write",
    };
    const blockedCategories = [...blockedCmdRisks, ...blockedPromptRisks].map((r) =>
      isZh ? r.category : (enCategoryMap[r.category] ?? r.ruleId),
    );
    const categories = [...new Set(blockedCategories)].join(" / ");
    return Object.freeze({
      allowed: false,
      reason: isZh
        ? `ACP 安全护栏拦截：检测到未在白名单放行的高危操作（${categories}）。请检查指令或在安全审计笔记 frontmatter allowlist 中显式放行。`
        : `ACP guardrail blocked: high-risk operation (${categories}) is not permitted by allowlist. Inspect the prompt or add an explicit rule to the security audit note frontmatter allowlist.`,
    });
  }
}
