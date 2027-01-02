import { indentationWidth, parseSessionLinkChild, parseV2ListLine } from "../../core/grammar-v2";
import { rewriteLineStatus } from "../../core/task-state";
import { detectLineEnding } from "../../core/text-lines";
import type {
  AgentProviderId,
  CustomAcpProviderEntry,
  DispatchDestination,
  DispatchMode,
  EffortLevel,
  PermissionMode,
  V2TaskStatus,
} from "../../core/v2-types";
import {
  locateAnchoredLine,
  type BlockAnchor,
  type BlockWriteQueue,
  type JournalTextPort,
} from "../../workspace/block-write-queue";
import type { LocalHostPort } from "../host/host-port";
import { buildSshInvocation, posixShellQuote } from "../host/ssh-command";
import { neutralizeLeadingDashOption } from "./cli-argv";
import { buildAgentResumeInvocation } from "./reply-router";

export interface GuardrailEvaluation {
  readonly allowed: boolean;
  readonly reason?: string;
}

/**
 * Pre-dispatch safety check hook (Wave 4 Security Allowlist Guardrails plug directly in here).
 */
export interface GuardrailCheckPort {
  evaluateDispatch(request: Readonly<{
    readonly provider: AgentProviderId;
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly permissionMode: PermissionMode;
    readonly prompt: string;
  }>): GuardrailEvaluation | Promise<GuardrailEvaluation>;
}

export interface DispatchInvocationSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

export interface DispatchRequest {
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly permissionMode: PermissionMode;
  readonly destination: DispatchDestination;
  readonly prompt: string;
  readonly draftPath?: string;
  /** When true (e.g. user edited the prompt inside DispatchModal), prefer `request.prompt` over disk read. */
  readonly preferRequestPrompt?: boolean;
  readonly cwd?: string;
  readonly title: string;
  readonly sourcePath?: string;
  readonly sourceAnchor?: BlockAnchor;
  readonly customAcp?: CustomAcpProviderEntry;
  /** `new` (default) starts a fresh session; `continue` resumes `resumeSessionId`; `redelegate` starts a fresh session and appends a second link. */
  readonly dispatchMode?: DispatchMode;
  readonly resumeSessionId?: string;
  /** Provider that owns `resumeSessionId` when metadata is known; a mismatch fails closed. */
  readonly resumeSessionProvider?: AgentProviderId;
  /** Explicit local CLI binary override (e.g. a custom `qoder`/`workbuddy`/`opencode` install path). */
  readonly commandOverride?: string;
}

export type BackgroundJobState = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface DispatchJobRecord {
  readonly jobId: string;
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly destination: DispatchDestination;
  readonly permissionMode: PermissionMode;
  readonly cwd?: string;
  readonly dispatchMode?: DispatchMode;
  readonly resumedSessionId?: string;
  readonly state: BackgroundJobState;
  readonly startedAtEpochMs: number;
  readonly endedAtEpochMs?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly errorReason?: string;
  readonly sourcePath?: string;
  readonly blockId?: string;
}

export type DispatchOutcome =
  | Readonly<{ readonly ok: true; readonly job: DispatchJobRecord }>
  | Readonly<{ readonly ok: false; readonly code: "guardrail-blocked" | "host-unavailable" | "spawn-failed"; readonly reason: string }>;

/**
 * Pure CLI command builder for all supported local & remote SSH ACP agents.
 * Always produces argv arrays for `shell: false` execution — zero shell interpolation.
 */
export function buildAgentCliInvocation(request: DispatchRequest): DispatchInvocationSpec {
  const {
    provider,
    model,
    effort,
    permissionMode,
    prompt,
    cwd,
    customAcp,
    dispatchMode,
    resumeSessionId,
    commandOverride,
  } = request;

  if (dispatchMode === "continue") {
    if (!resumeSessionId || resumeSessionId.trim().length === 0) {
      throw new Error("Continue dispatch requires a non-empty resumeSessionId.");
    }
    return buildAgentResumeInvocation(
      provider,
      resumeSessionId.trim(),
      prompt,
      cwd,
      customAcp,
      commandOverride,
    );
  }

  if (model !== undefined && (model.trim().startsWith("-") || /[\r\n\0]/.test(model))) {
    throw new Error(`Unsafe model option: ${JSON.stringify(model)}`);
  }
  if (effort !== undefined && (effort.trim().startsWith("-") || /[\r\n\0]/.test(effort))) {
    throw new Error(`Unsafe effort option: ${JSON.stringify(effort)}`);
  }
  const positionalPrompt = neutralizeLeadingDashOption(prompt);

  if (provider.startsWith("acp:") && customAcp?.command) {
    const baseArgs = [...(customAcp.args ?? []), "--mode", permissionMode];
    if (model) baseArgs.push("--model", model);
    if (effort) baseArgs.push("--effort", effort);
    baseArgs.push("--prompt", positionalPrompt);
    if (customAcp.sshHost) {
      const sshInv = buildSshInvocation(customAcp.sshHost, customAcp.command, baseArgs);
      return Object.freeze({
        command: sshInv.command,
        args: sshInv.args,
        ...(cwd ? { cwd } : {}),
      });
    }
    return Object.freeze({
      command: customAcp.command,
      args: Object.freeze(baseArgs),
      ...(cwd ? { cwd } : {}),
    });
  }

  if (provider === "claude") {
    const args: string[] = ["-p", positionalPrompt, "--output-format", "stream-json"];
    if (model) args.push("--model", model);
    if (permissionMode === "plan") args.push("--permission-mode", "plan");
    else if (permissionMode === "accept-edits") args.push("--permission-mode", "acceptEdits");
    else if (permissionMode === "auto") args.push("--permission-mode", "bypassPermissions");
    return Object.freeze({ command: commandOverride ?? "claude", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  if (provider === "codex") {
    const args: string[] = ["exec", "--json"];
    if (model) args.push("-m", model);
    if (permissionMode === "plan") args.push("--sandbox", "read-only");
    else if (permissionMode === "auto") args.push("--full-auto");
    else if (permissionMode === "accept-edits") args.push("--sandbox", "workspace-write");
    args.push(positionalPrompt);
    return Object.freeze({ command: commandOverride ?? "codex", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  if (provider === "antigravity") {
    const args: string[] = [];
    if (permissionMode === "plan" || permissionMode === "auto" || permissionMode === "accept-edits") {
      args.push("--mode", permissionMode);
    }
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    args.push("-p", positionalPrompt);
    return Object.freeze({ command: commandOverride ?? "agy", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  if (provider === "gemini-cli") {
    const args: string[] = ["-p", positionalPrompt];
    if (model) args.push("-m", model);
    return Object.freeze({ command: commandOverride ?? "gemini", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  if (provider === "opencode") {
    const args: string[] = ["run"];
    if (model) args.push("-m", model);
    args.push(positionalPrompt);
    return Object.freeze({ command: commandOverride ?? "opencode", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  if (provider === "qoder") {
    const args: string[] = [];
    if (model) args.push("--model", model);
    args.push("-p", positionalPrompt);
    return Object.freeze({ command: commandOverride ?? "qoder", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  if (provider === "workbuddy") {
    const args: string[] = [];
    if (model) args.push("--model", model);
    args.push("-p", positionalPrompt);
    return Object.freeze({ command: commandOverride ?? "workbuddy", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  if (provider === "deepseek-harness") {
    const args: string[] = ["run", "--prompt", positionalPrompt];
    if (model) args.push("--model", model);
    return Object.freeze({ command: commandOverride ?? "dsh", args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
  }

  // Generic local CLI fallback by normalized provider ID
  const cmd = commandOverride ?? (provider.startsWith("acp:") ? provider.slice(4) : provider);
  const args: string[] = ["--mode", permissionMode];
  if (model) args.push("--model", model);
  args.push(positionalPrompt);
  return Object.freeze({ command: cmd, args: Object.freeze(args), ...(cwd ? { cwd } : {}) });
}

interface DelegationMutationMeta {
  readonly blockId: string;
  readonly linkInserted: boolean;
  readonly previousStatus?: V2TaskStatus;
}

function sanitizeLinkLabel(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, " ")
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .replace(/\s+/g, " ")
    .trim();
}

async function markSourceTaskDelegated(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  sourcePath: string,
  anchor: BlockAnchor,
  provider: AgentProviderId,
  title: string,
  sessionId: string,
): Promise<DelegationMutationMeta | undefined> {
  const outcome = await queue.mutate<DelegationMutationMeta | undefined>(port, sourcePath, (current) => {
    const located = locateAnchoredLine(current, anchor);
    if (!located.ok) return located;
    const eol = detectLineEnding(current);
    const lines = current.split(/\r?\n/);
    const line = lines[located.lineNumber]!;
    const parsed = parseV2ListLine(line);
    if (!parsed) return Object.freeze({ ok: false, code: "invalid-target" });

    const previousStatus = parsed.status;
    let nextLine = rewriteLineStatus(line, "DELEGATED");
    let blockId = parsed.blockId;
    if (!blockId) {
      blockId = `ad-${sessionId.slice(-8)}`;
      nextLine = `${nextLine.trimEnd()} ^${blockId}`;
    }
    lines[located.lineNumber] = nextLine;

    const parentWs = /^([ \t]*)/.exec(line)![1]!;
    const childIndent = `${parentWs}  `;
    const safeTitle = sanitizeLinkLabel(title) || sessionId;
    const linkLine = `${childIndent}- 🔗 [${provider}: ${safeTitle}](agent-deck://session/${provider}/${sessionId})`;

    // Insert link line beneath task if not already present
    let hasLink = false;
    let insertAt = located.lineNumber + 1;
    for (let i = located.lineNumber + 1; i < lines.length; i += 1) {
      const candidate = lines[i]!;
      if (candidate.trim() === "") break;
      if (indentationWidth(/^([ \t]*)/.exec(candidate)![1]!) <= parsed.indent) break;
      if (parseSessionLinkChild(candidate, i)?.sessionId === sessionId) {
        hasLink = true;
        break;
      }
      insertAt = i + 1;
    }
    if (!hasLink) lines.splice(insertAt, 0, linkLine);

    return Object.freeze({
      ok: true,
      changed: true,
      markdown: lines.join(eol),
      meta: Object.freeze({
        blockId,
        linkInserted: !hasLink,
        ...(previousStatus ? { previousStatus } : {}),
      }),
    });
  });

  return outcome.ok ? outcome.meta : undefined;
}

async function rollbackSourceTaskDelegation(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  sourcePath: string,
  anchor: BlockAnchor,
  previousStatus: V2TaskStatus | undefined,
  sessionId: string,
  linkInserted: boolean,
): Promise<void> {
  await queue.mutate(port, sourcePath, (current) => {
    const located = locateAnchoredLine(current, anchor);
    if (!located.ok) return located;
    const eol = detectLineEnding(current);
    const lines = current.split(/\r?\n/);
    const line = lines[located.lineNumber]!;
    const parsed = parseV2ListLine(line);
    if (!parsed) return Object.freeze({ ok: false, code: "invalid-target" });

    let changed = false;
    if (previousStatus && parsed.status === "DELEGATED") {
      lines[located.lineNumber] = rewriteLineStatus(line, previousStatus);
      changed = true;
    }

    // Remove only the dead 🔗 session link created for the failed spawn;
    // a `continue` dispatch must never remove the task's pre-existing link.
    if (linkInserted) {
      for (let i = located.lineNumber + 1; i < lines.length; i += 1) {
        const candidate = lines[i]!;
        if (candidate.trim() === "") break;
        if (indentationWidth(/^([ \t]*)/.exec(candidate)![1]!) <= parsed.indent) break;
        if (parseSessionLinkChild(candidate, i)?.sessionId === sessionId) {
          lines.splice(i, 1);
          changed = true;
          break;
        }
      }
    }

    return Object.freeze({
      ok: true,
      changed,
      markdown: changed ? lines.join(eol) : current,
    });
  });
}

export interface AcpDispatcherDependencies {
  readonly host: LocalHostPort;
  readonly queue: BlockWriteQueue;
  readonly textPort: JournalTextPort;
  readonly guardrails?: GuardrailCheckPort;
  readonly getTimeoutMs?: () => number;
  readonly now?: () => number;
}

const DEFAULT_DISPATCH_TIMEOUT_MS = 900_000;
const MAX_RETAINED_COMPLETED_JOBS = 100;
const MAX_RETAINED_JOB_OUTPUT_CHARS = 4_096;

function truncateRetainedOutput(raw: string): string {
  if (raw.length <= MAX_RETAINED_JOB_OUTPUT_CHARS) return raw;
  return `${raw.slice(0, MAX_RETAINED_JOB_OUTPUT_CHARS - 1)}…`;
}

/**
 * Builds a shell-injection-safe terminal launch invocation for `destination: "terminal"`.
 * Returns `undefined` when the current platform has no safe native terminal wrapper.
 */
export function buildTerminalLaunchSpec(
  platform: LocalHostPort["platform"],
  invocation: DispatchInvocationSpec,
): DispatchInvocationSpec | undefined {
  if (platform === "darwin") {
    const cdPrefix = invocation.cwd ? `cd ${posixShellQuote(invocation.cwd)} && ` : "";
    const commandString = `${cdPrefix}${[invocation.command, ...invocation.args].map(posixShellQuote).join(" ")}`;
    return Object.freeze({
      command: "osascript",
      args: Object.freeze([
        "-e",
        "on run argv",
        "-e",
        'tell application "Terminal" to do script (item 1 of argv)',
        "-e",
        "end run",
        "--",
        commandString,
      ]),
      ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
    });
  }
  if (platform === "linux") {
    return Object.freeze({
      command: "x-terminal-emulator",
      args: Object.freeze(["-e", invocation.command, ...invocation.args]),
      ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
    });
  }
  return undefined;
}

/**
 * Manages safe local/SSH Agent dispatch, pre-dispatch guardrails, atomic journal delegation
 * (`TODO -> DELEGATED` + `🔗` link), cancellable child processes (`AbortController`),
 * configurable dispatch timeouts, and background job tracking with cancel & retry.
 */
export class AcpDispatcher {
  readonly #deps: AcpDispatcherDependencies;
  readonly #jobs = new Map<string, DispatchJobRecord>();
  readonly #requests = new Map<string, DispatchRequest>();
  readonly #controllers = new Map<string, AbortController>();
  readonly #cancelled = new Set<string>();
  readonly #listeners = new Set<(jobs: readonly DispatchJobRecord[]) => void>();
  #seq = 0;
  #disposed = false;

  constructor(deps: AcpDispatcherDependencies) {
    this.#deps = deps;
  }

  get jobs(): readonly DispatchJobRecord[] {
    return Object.freeze([...this.#jobs.values()].sort((a, b) => b.startedAtEpochMs - a.startedAtEpochMs));
  }

  subscribe(listener: (jobs: readonly DispatchJobRecord[]) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  dispose(): void {
    this.#disposed = true;
    for (const [jobId, controller] of [...this.#controllers.entries()]) {
      this.#cancelled.add(jobId);
      controller.abort();
    }
    this.#controllers.clear();
    this.#jobs.clear();
    this.#requests.clear();
    this.#cancelled.clear();
    this.#listeners.clear();
  }

  async dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    if (this.#disposed) {
      return Object.freeze({
        ok: false,
        code: "host-unavailable",
        reason: "Dispatcher has been disposed.",
      });
    }
    if (!this.#deps.host.isDesktop) {
      return Object.freeze({
        ok: false,
        code: "host-unavailable",
        reason: "Local CLI dispatch requires Obsidian Desktop.",
      });
    }

    // If a draftPath exists and user did not override in-modal, honor "发送时以草稿文件为准"
    let effectivePrompt = request.prompt;
    if (request.draftPath && !request.preferRequestPrompt) {
      const liveDraft = await this.#deps.textPort.read(request.draftPath);
      if (this.#disposed) {
        return Object.freeze({
          ok: false,
          code: "host-unavailable",
          reason: "Dispatcher has been disposed.",
        });
      }
      if (liveDraft && liveDraft.trim().length > 0) effectivePrompt = liveDraft;
    }

    const effectiveReq: DispatchRequest = Object.freeze({ ...request, prompt: effectivePrompt });
    let invocation: DispatchInvocationSpec;
    try {
      invocation = buildAgentCliInvocation(effectiveReq);
    } catch (error) {
      return Object.freeze({
        ok: false,
        code: "guardrail-blocked",
        reason: error instanceof Error ? error.message : String(error),
      });
    }

    if (this.#deps.guardrails) {
      const check = await this.#deps.guardrails.evaluateDispatch({
        provider: effectiveReq.provider,
        command: invocation.command,
        args: invocation.args,
        ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
        permissionMode: effectiveReq.permissionMode,
        prompt: effectivePrompt,
      });
      if (this.#disposed) {
        return Object.freeze({
          ok: false,
          code: "host-unavailable",
          reason: "Dispatcher has been disposed.",
        });
      }
      if (!check.allowed) {
        return Object.freeze({
          ok: false,
          code: "guardrail-blocked",
          reason: check.reason ?? "Blocked by security allowlist guardrail.",
        });
      }
    }

    const dispatchMode = effectiveReq.dispatchMode ?? "new";
    if (dispatchMode === "continue" && (!effectiveReq.resumeSessionId || effectiveReq.resumeSessionId.trim().length === 0)) {
      return Object.freeze({
        ok: false,
        code: "guardrail-blocked",
        reason: "Continue dispatch requires a non-empty resumeSessionId.",
      });
    }
    // Fail closed when session metadata says the resume id belongs to another provider; this is
    // what previously produced `claude --resume <codex-id>` plus a fabricated journal link.
    if (
      dispatchMode === "continue"
      && effectiveReq.resumeSessionProvider !== undefined
      && effectiveReq.resumeSessionProvider !== effectiveReq.provider
    ) {
      return Object.freeze({
        ok: false,
        code: "guardrail-blocked",
        reason: `Resume session belongs to ${effectiveReq.resumeSessionProvider}, not ${effectiveReq.provider}.`,
      });
    }

    const nowMs = this.#deps.now ? this.#deps.now() : Date.now();
    this.#seq += 1;
    const jobId = `job-${nowMs}-${this.#seq}`;
    const sessionId =
      dispatchMode === "continue"
        ? effectiveReq.resumeSessionId!.trim()
        : `disp-${nowMs.toString(36)}-${this.#seq}`;

    let delegationMeta: DelegationMutationMeta | undefined;
    if (effectiveReq.sourcePath && effectiveReq.sourceAnchor) {
      delegationMeta = await markSourceTaskDelegated(
        this.#deps.queue,
        this.#deps.textPort,
        effectiveReq.sourcePath,
        effectiveReq.sourceAnchor,
        effectiveReq.provider,
        effectiveReq.title,
        sessionId,
      );
      if (this.#disposed) {
        return Object.freeze({
          ok: false,
          code: "host-unavailable",
          reason: "Dispatcher has been disposed.",
        });
      }
      // A stale anchor / CAS mismatch must fail closed before spawning: otherwise the CLI runs
      // with no journal link and the user gets an orphaned agent with no conflict notice.
      if (!delegationMeta) {
        return Object.freeze({
          ok: false,
          code: "guardrail-blocked",
          reason: "Source task changed before dispatch; no agent was spawned.",
        });
      }
    }
    const boundBlockId = delegationMeta?.blockId;

    const runningJob: DispatchJobRecord = Object.freeze({
      jobId,
      sessionId,
      provider: effectiveReq.provider,
      title: effectiveReq.title,
      destination: effectiveReq.destination,
      permissionMode: effectiveReq.permissionMode,
      ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
      ...(dispatchMode !== "new" ? { dispatchMode } : {}),
      ...(dispatchMode === "continue" ? { resumedSessionId: sessionId } : {}),
      state: "running",
      startedAtEpochMs: nowMs,
      ...(effectiveReq.sourcePath ? { sourcePath: effectiveReq.sourcePath } : {}),
      ...(boundBlockId ? { blockId: boundBlockId } : {}),
    });
    this.#jobs.set(jobId, runningJob);
    this.#requests.set(jobId, effectiveReq);
    this.#emit();

    const controller = new AbortController();
    this.#controllers.set(jobId, controller);

    if (effectiveReq.destination === "desktop-handoff" && invocation.cwd) {
      await this.#deps.host.openExternalPath(invocation.cwd);
      if (this.#disposed || this.#cancelled.has(jobId)) {
        this.#controllers.delete(jobId);
        return Object.freeze({
          ok: false,
          code: "spawn-failed",
          reason: "Dispatcher disposed before job started",
        });
      }
    }

    const timeoutMs = Math.max(
      5_000,
      this.#deps.getTimeoutMs ? this.#deps.getTimeoutMs() : DEFAULT_DISPATCH_TIMEOUT_MS,
    );

    let spawnResult;
    try {
      if (effectiveReq.destination === "terminal") {
        const termSpec = buildTerminalLaunchSpec(this.#deps.host.platform, invocation);
        if (termSpec) {
          const termRes = await this.#deps.host.spawnLocal(termSpec.command, termSpec.args, {
            ...(termSpec.cwd ? { cwd: termSpec.cwd } : {}),
            timeoutMs,
            signal: controller.signal,
          });
          // If platform terminal wrapper is absent (`ENOENT`), fall back cleanly to direct execution
          spawnResult =
            !termRes.ok && termRes.errorCode === "ENOENT"
              ? await this.#deps.host.spawnLocal(invocation.command, invocation.args, {
                  ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
                  timeoutMs,
                  signal: controller.signal,
                })
              : termRes;
        } else {
          spawnResult = await this.#deps.host.spawnLocal(invocation.command, invocation.args, {
            ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
            timeoutMs,
            signal: controller.signal,
          });
        }
      } else {
        spawnResult = await this.#deps.host.spawnLocal(invocation.command, invocation.args, {
          ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
          timeoutMs,
          signal: controller.signal,
        });
      }
    } finally {
      this.#controllers.delete(jobId);
    }

    const endedAtEpochMs = this.#deps.now ? this.#deps.now() : Date.now();
    const wasCancelled = this.#disposed || this.#cancelled.has(jobId) || spawnResult.aborted === true;
    if (this.#disposed) {
      return Object.freeze({
        ok: false,
        code: "spawn-failed",
        reason: "Dispatcher disposed before job finished",
      });
    }
    const isImmediateSpawnFailure =
      !spawnResult.ok
      && !wasCancelled
      && (spawnResult.errorCode === "ENOENT"
        || spawnResult.errorCode === "EACCES"
        || spawnResult.errorCode === "spawn-failed"
        || spawnResult.errorCode === "spawn-error"
        || spawnResult.exitCode === -1);
    if (isImmediateSpawnFailure && effectiveReq.sourcePath && effectiveReq.sourceAnchor && delegationMeta) {
      await rollbackSourceTaskDelegation(
        this.#deps.queue,
        this.#deps.textPort,
        effectiveReq.sourcePath,
        {
          blockId: delegationMeta.blockId,
          ...(effectiveReq.sourceAnchor.lineNumber !== undefined
            ? { lineNumber: effectiveReq.sourceAnchor.lineNumber }
            : {}),
        },
        delegationMeta.previousStatus,
        sessionId,
        delegationMeta.linkInserted,
      );
    }
    const boundedStdout = truncateRetainedOutput(spawnResult.stdout);
    const boundedStderr = truncateRetainedOutput(spawnResult.stderr);
    const finalJob: DispatchJobRecord = Object.freeze({
      ...runningJob,
      state: wasCancelled ? "cancelled" : spawnResult.ok ? "completed" : "failed",
      endedAtEpochMs,
      stdout: boundedStdout,
      stderr: boundedStderr,
      ...(!spawnResult.ok && !wasCancelled
        ? { errorReason: boundedStderr || spawnResult.errorCode || `exit ${String(spawnResult.exitCode)}` }
        : {}),
    });
    if (this.#disposed) {
      return Object.freeze({
        ok: false,
        code: "spawn-failed",
        reason: "Dispatcher disposed before job finished",
      });
    }
    this.#jobs.set(jobId, finalJob);
    this.#pruneCompletedJobs();
    this.#emit();

    if (!spawnResult.ok && !wasCancelled) {
      return Object.freeze({
        ok: false,
        code: "spawn-failed",
        reason: finalJob.errorReason ?? "CLI invocation failed",
      });
    }
    return Object.freeze({ ok: true, job: finalJob });
  }

  dismiss(jobId: string): boolean {
    if (!this.#jobs.has(jobId)) return false;
    this.#jobs.delete(jobId);
    this.#requests.delete(jobId);
    this.#cancelled.delete(jobId);
    this.#emit();
    return true;
  }

  cancel(jobId: string): boolean {
    const existing = this.#jobs.get(jobId);
    if (
      !existing
      || existing.state === "completed"
      || existing.state === "failed"
      || existing.state === "cancelled"
    ) {
      return false;
    }
    this.#cancelled.add(jobId);
    const controller = this.#controllers.get(jobId);
    if (controller) {
      controller.abort();
      this.#controllers.delete(jobId);
    }
    this.#jobs.set(
      jobId,
      Object.freeze({
        ...existing,
        state: "cancelled",
        endedAtEpochMs: this.#deps.now ? this.#deps.now() : Date.now(),
      }),
    );
    this.#emit();
    return true;
  }

  async retry(jobId: string): Promise<DispatchOutcome> {
    const prior = this.#requests.get(jobId);
    if (!prior) {
      return Object.freeze({
        ok: false,
        code: "spawn-failed",
        reason: `Unknown dispatch job: ${jobId}`,
      });
    }
    return this.dispatch(prior);
  }

  #pruneCompletedJobs(): void {
    const finished: DispatchJobRecord[] = [];
    for (const job of this.#jobs.values()) {
      if (job.state !== "running" && job.state !== "queued") {
        finished.push(job);
      }
    }
    if (finished.length <= MAX_RETAINED_COMPLETED_JOBS) return;
    finished.sort((a, b) => (a.endedAtEpochMs ?? a.startedAtEpochMs) - (b.endedAtEpochMs ?? b.startedAtEpochMs));
    const excess = finished.length - MAX_RETAINED_COMPLETED_JOBS;
    for (let i = 0; i < excess; i += 1) {
      const id = finished[i]!.jobId;
      this.#jobs.delete(id);
      this.#requests.delete(id);
      this.#cancelled.delete(id);
    }
  }

  #emit(): void {
    const snapshot = this.jobs;
    for (const listener of [...this.#listeners]) listener(snapshot);
  }
}
