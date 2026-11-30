import {
  classifyToolInvocationRisk,
  matchesAllowlist,
  parseAllowlistFromMarkdown,
} from "../../core/security-rules";
import type { AllowlistRule } from "../../core/v2-types";
import type { JournalTextPort } from "../../workspace/block-write-queue";
import type { GuardrailCheckPort, GuardrailEvaluation } from "./acp-dispatcher";

export interface GuardrailEnforcerOptions {
  readonly textPort: JournalTextPort;
  readonly getAuditNotePath: () => string;
}

/**
 * Live ACP Pre-Dispatch Guardrail Enforcer (`M16`), implementing Wave 3's `GuardrailCheckPort`.
 * - Loads & caches frontmatter `allowlist` rules (`path:<glob>`, `cmd:<pattern>`) from `Agent Deck/安全审计.md`.
 * - Recomputes cache on demand via `recomputeAllowlistCache()` (wired to command `重算 ACP 护栏缓存`).
 * - Blocks unallowlisted high-risk commands/prompts before `AcpDispatcher` ever spawns a local CLI!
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

    const commandLine = `${request.command} ${request.args.join(" ")}`.trim();
    const inspectedText = `${commandLine}\n${request.prompt}`;
    const classified = classifyToolInvocationRisk("dispatch", inspectedText, request.cwd);

    if (classified.isBenignBuildNoise || classified.matches.length === 0) {
      return Object.freeze({ allowed: true });
    }

    const highRisks = classified.matches.filter((m) => m.severity === "high");
    if (highRisks.length === 0) {
      return Object.freeze({ allowed: true });
    }

    if (matchesAllowlist(this.#cachedRules, inspectedText, classified.extractedPath ?? request.cwd)) {
      return Object.freeze({ allowed: true });
    }

    const categories = [...new Set(highRisks.map((r) => r.category))].join(" / ");
    return Object.freeze({
      allowed: false,
      reason: `ACP 安全护栏拦截：检测到未在白名单放行的高危操作（${categories}）。请检查指令或在安全审计笔记 frontmatter allowlist 中显式放行。`,
    });
  }
}
