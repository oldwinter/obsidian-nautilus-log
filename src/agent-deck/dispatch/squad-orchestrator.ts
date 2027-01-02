import {
  parseCopilotSquadPlanJson,
  type ProviderReadiness,
  type SquadSubtaskDraft,
} from "../../core/squad-planner";
import { detectLineEnding } from "../../core/text-lines";
import type { AgentProviderId, PermissionMode } from "../../core/v2-types";
import { locateAnchoredLine, type BlockWriteQueue, type JournalTextPort } from "../../workspace/block-write-queue";
import { updateTaskStatus } from "../../workspace/journal-writer";
import type { AcpDispatcher, DispatchJobRecord } from "./acp-dispatcher";

export const MAX_STEWARD_FOLLOWUP_ROUNDS = 2;
export const STEWARD_CHECKIN_INTERVAL_MS = 15 * 60_000;

export interface SquadRunConfig {
  readonly projectName: string;
  readonly cwd?: string;
  readonly targetNotePath: string;
  readonly goal: string;
  readonly subtasks: readonly SquadSubtaskDraft[];
  readonly permissionMode: PermissionMode;
  readonly stewardEnabled: boolean;
  readonly stewardProvider: AgentProviderId;
  readonly autoFollowUp: boolean;
  readonly readiness: readonly ProviderReadiness[];
}

export interface SquadSubtaskOutcome {
  readonly subtaskId: string;
  readonly title: string;
  readonly batch: 1 | 2 | 3;
  readonly provider: AgentProviderId;
  readonly failoverFrom?: AgentProviderId;
  readonly blockId: string;
  readonly ok: boolean;
  readonly summary: string;
  readonly job?: DispatchJobRecord;
}

export interface SquadRunResult {
  readonly runId: string;
  readonly completedWaves: number;
  readonly outcomes: readonly SquadSubtaskOutcome[];
  readonly stewardSynthesized: boolean;
  readonly followUpRoundsExecuted: number;
  readonly failedCount: number;
}

function isQuotaOrProviderError(reason?: string): boolean {
  if (!reason) return false;
  return /\b(429|rate[_ -]?limit|quota|credit|overloaded|capacity|ENOENT|unavailable)\b/i.test(reason);
}

function pickFailoverProvider(
  failedProvider: AgentProviderId,
  readiness: readonly ProviderReadiness[],
  exhausted: ReadonlySet<AgentProviderId>,
): AgentProviderId | undefined {
  for (const entry of readiness) {
    if (
      entry.installed
      && !entry.rateLimited
      && entry.provider !== failedProvider
      && !exhausted.has(entry.provider)
    ) {
      return entry.provider;
    }
  }
  return undefined;
}

function sanitizeOneLine(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Writes the parent project task + staged child subtask lines (`B1/B2/B3` badges) into the target note
 * atomically via `BlockWriteQueue`, preserving the file's existing line ending (LF/CRLF).
 */
async function writeSquadSubtasksToNote(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  targetNotePath: string,
  projectName: string,
  goal: string,
  subtasks: readonly SquadSubtaskDraft[],
  runPrefix: string,
): Promise<ReadonlyMap<string, string>> {
  const blockIds = new Map<string, string>();
  const parentBlockId = `${runPrefix}-root`;
  const safeProject = sanitizeOneLine(projectName) || "Untitled Project";
  const safeGoal = sanitizeOneLine(goal) || safeProject;

  const childLines = subtasks.map((sub, idx) => {
    const childId = `${runPrefix}-t${idx + 1}`;
    blockIds.set(sub.id, childId);
    return `  - TODO [B${sub.batch}] @${sub.provider} ${sanitizeOneLine(sub.title)} ^${childId}`;
  });
  const blockLines = [
    `- DOING [#A] [[${safeProject}]] ${safeGoal} ^${parentBlockId}`,
    ...childLines,
  ];

  await queue.enqueue(targetNotePath, async () => {
    const existing = await port.read(targetNotePath);
    if (existing === undefined) {
      if (!port.create) return;
      await port.create(targetNotePath, `# ${safeProject}\n\n${blockLines.join("\n")}\n`);
      return;
    }
    const eol = detectLineEnding(existing);
    const blockText = blockLines.join(eol);
    const endsWithNewline = existing.endsWith("\r\n") || existing.endsWith("\n");
    const sep = endsWithNewline ? eol : `${eol}${eol}`;
    await port.write(targetNotePath, existing, `${existing}${sep}${blockText}${eol}`);
  });

  return blockIds;
}

/**
 * Persists Steward follow-up subtasks under the parent squad block `^<runId>-root`
 * BEFORE dispatching them so every follow-up subtask has a valid Markdown source anchor.
 */
async function appendFollowUpSubtasksToNote(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  targetNotePath: string,
  parentBlockId: string,
  subtasks: readonly SquadSubtaskDraft[],
  runId: string,
  followUpRound: number,
  blockIds: Map<string, string>,
): Promise<void> {
  const linesToInsert: string[] = [];
  subtasks.forEach((sub, idx) => {
    const childId = `${runId}-f${followUpRound}-t${idx + 1}`;
    blockIds.set(sub.id, childId);
    const mention = sub.model ? `@${sub.provider}/${sub.model}` : `@${sub.provider}`;
    linesToInsert.push(`  - TODO [F${followUpRound}] ${mention} ${sanitizeOneLine(sub.title)} ^${childId}`);
  });
  if (linesToInsert.length === 0) return;

  await queue.enqueue(targetNotePath, async () => {
    const existing = await port.read(targetNotePath);
    if (existing === undefined) return;
    const eol = detectLineEnding(existing);
    const hadTrailingNewline = existing.endsWith("\n") || existing.endsWith("\r\n");
    const lines = existing.split(/\r?\n/);
    if (hadTrailingNewline && lines[lines.length - 1] === "") lines.pop();

    const located = locateAnchoredLine(existing, { blockId: parentBlockId });
    if (located.ok) {
      let insertAt = located.lineNumber + 1;
      while (insertAt < lines.length && lines[insertAt]!.trim() !== "" && /^[ \t]+/.test(lines[insertAt]!)) {
        insertAt += 1;
      }
      lines.splice(insertAt, 0, ...linesToInsert);
    } else {
      lines.push(...linesToInsert);
    }
    const nextContent = lines.join(eol) + (hadTrailingNewline ? eol : "");
    await port.write(targetNotePath, existing, nextContent);
  });
}

export interface SquadOrchestratorDependencies {
  readonly dispatcher: AcpDispatcher;
  readonly queue: BlockWriteQueue;
  readonly textPort: JournalTextPort;
  readonly checkInIntervalMs?: number;
  readonly onCheckIn?: (runId: string, activeSubtasks: readonly string[]) => void;
  readonly now?: () => number;
}

/**
 * Multi-Agent Squad Orchestrator (`M04`):
 * - Executes staged waves (`Batch 1 -> Batch 2 -> Batch 3`) with upstream handoff summaries.
 * - Detects quota/provider failures and fails over cleanly to healthy installed providers.
 * - Runs Steward synthesis after waves complete (marking cards `DONE`/`TOREVIEW` and running
 *   up to 2 bounded auto-follow-up rounds when Steward outputs follow-up JSON tasks).
 * - Manages a 15-minute stall check-in timer cleanly disposed on completion or `dispose()`.
 */
export class SquadOrchestrator {
  readonly #deps: SquadOrchestratorDependencies;
  readonly #timers = new Set<ReturnType<typeof setInterval>>();
  #disposed = false;
  #seq = 0;

  constructor(deps: SquadOrchestratorDependencies) {
    this.#deps = deps;
  }

  get activeTimerCount(): number {
    return this.#timers.size;
  }

  dispose(): void {
    this.#disposed = true;
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers.clear();
  }

  async runSquad(config: SquadRunConfig): Promise<SquadRunResult> {
    const nowMs = this.#deps.now ? this.#deps.now() : Date.now();
    this.#seq += 1;
    const runId = `sq-${nowMs.toString(36)}-${this.#seq}`;
    if (this.#disposed) {
      return Object.freeze({
        runId,
        completedWaves: 0,
        outcomes: Object.freeze([]),
        stewardSynthesized: false,
        followUpRoundsExecuted: 0,
        failedCount: 0,
      });
    }
    const blockIds = new Map(
      await writeSquadSubtasksToNote(
        this.#deps.queue,
        this.#deps.textPort,
        config.targetNotePath,
        config.projectName,
        config.goal,
        config.subtasks,
        runId,
      ),
    );

    const activeNames = new Set<string>();
    const intervalMs = this.#deps.checkInIntervalMs ?? STEWARD_CHECKIN_INTERVAL_MS;
    const checkInTimer =
      config.stewardEnabled && intervalMs > 0
        ? setInterval(() => {
            if (this.#disposed) return;
            this.#deps.onCheckIn?.(runId, [...activeNames]);
          }, intervalMs)
        : undefined;
    if (checkInTimer) this.#timers.add(checkInTimer);

    const outcomes: SquadSubtaskOutcome[] = [];
    const exhaustedProviders = new Set<AgentProviderId>();
    let completedWaves = 0;
    let stewardSynthesized = false;
    let followUpRoundsExecuted = 0;

    try {
      const executeWaveBatch = async (
        tasks: readonly SquadSubtaskDraft[],
        handoffContext: string,
      ): Promise<readonly SquadSubtaskOutcome[]> => {
        const waveOutcomes = await Promise.all(
          tasks.map(async (task): Promise<SquadSubtaskOutcome> => {
            const blockId = blockIds.get(task.id) ?? `${runId}-${task.id}`;
            activeNames.add(task.title);
            try {
              const prompt = [
                `项目：${config.projectName}`,
                `总目标：${config.goal}`,
                `当前子任务：${task.title}`,
                ...(task.instructions ? [`补充要求：${task.instructions}`] : []),
                ...(handoffContext ? [`上一波次产出摘要：\n${handoffContext}`] : []),
              ].join("\n\n");

              let chosenProvider = task.provider;
              let failoverFrom: AgentProviderId | undefined;
              let res = await this.#deps.dispatcher.dispatch({
                provider: chosenProvider,
                ...(task.model ? { model: task.model } : {}),
                permissionMode: config.permissionMode,
                destination: "background",
                prompt,
                ...(config.cwd ? { cwd: config.cwd } : {}),
                title: task.title,
                sourcePath: config.targetNotePath,
                sourceAnchor: { blockId },
              });

              if (!res.ok && isQuotaOrProviderError(res.reason)) {
                exhaustedProviders.add(chosenProvider);
                const backup = pickFailoverProvider(chosenProvider, config.readiness, exhaustedProviders);
                if (backup) {
                  failoverFrom = chosenProvider;
                  chosenProvider = backup;
                  res = await this.#deps.dispatcher.dispatch({
                    provider: chosenProvider,
                    permissionMode: config.permissionMode,
                    destination: "background",
                    prompt,
                    ...(config.cwd ? { cwd: config.cwd } : {}),
                    title: task.title,
                    sourcePath: config.targetNotePath,
                    sourceAnchor: { blockId },
                  });
                }
              }

              const nextStatus = res.ok ? "TOREVIEW" : "PAUSED";
              await updateTaskStatus(
                this.#deps.queue,
                this.#deps.textPort,
                config.targetNotePath,
                { blockId },
                nextStatus,
              );

              return Object.freeze({
                subtaskId: task.id,
                title: task.title,
                batch: task.batch,
                provider: chosenProvider,
                ...(failoverFrom ? { failoverFrom } : {}),
                blockId,
                ok: res.ok,
                summary: res.ok
                  ? (res.job.stdout?.trim() || `${task.title} 完成`)
                  : `失败：${res.reason}`,
                ...(res.ok ? { job: res.job } : {}),
              });
            } finally {
              activeNames.delete(task.title);
            }
          }),
        );
        return waveOutcomes;
      };

      // Staged waves: Batch 1 -> Batch 2 -> Batch 3
      let handoffSummary = "";
      for (const batchNum of [1, 2, 3] as const) {
        if (this.#disposed) break;
        const batchTasks = config.subtasks.filter((t) => t.batch === batchNum);
        if (batchTasks.length === 0) continue;
        const waveRes = await executeWaveBatch(batchTasks, handoffSummary);
        outcomes.push(...waveRes);
        completedWaves += 1;
        handoffSummary = [
          handoffSummary,
          ...waveRes.map((o) => `- [B${batchNum}] ${o.title} (${o.provider}): ${o.summary.slice(0, 180)}`),
        ]
          .filter(Boolean)
          .join("\n");
      }

      // Steward synthesis + bounded auto-follow-up (max 2 rounds)
      if (config.stewardEnabled && !this.#disposed) {
        let stewardProvider = config.stewardProvider;
        for (let round = 0; round <= (config.autoFollowUp ? MAX_STEWARD_FOLLOWUP_ROUNDS : 0); round += 1) {
          if (this.#disposed) break;
          const synthPrompt = [
            `你是大管家 Agent，请汇总「${config.projectName}」各波次产出并验收：`,
            handoffSummary,
            config.autoFollowUp && round < MAX_STEWARD_FOLLOWUP_ROUNDS
              ? "如发现必须补齐的遗漏项，请返回 JSON 数组 `{ \"subtasks\": [...] }`；如全部验收通过，请返回 PASS。"
              : "请输出最终验收总结。",
          ].join("\n\n");

          let synthRes = await this.#deps.dispatcher.dispatch({
            provider: stewardProvider,
            permissionMode: config.permissionMode,
            destination: "background",
            prompt: synthPrompt,
            ...(config.cwd ? { cwd: config.cwd } : {}),
            title: `大管家验收：${config.projectName}`,
          });

          // Failover Steward if primary Steward hits quota/error
          if (!synthRes.ok && isQuotaOrProviderError(synthRes.reason)) {
            exhaustedProviders.add(stewardProvider);
            const backupSteward = pickFailoverProvider(stewardProvider, config.readiness, exhaustedProviders);
            if (backupSteward) {
              stewardProvider = backupSteward;
              synthRes = await this.#deps.dispatcher.dispatch({
                provider: stewardProvider,
                permissionMode: config.permissionMode,
                destination: "background",
                prompt: synthPrompt,
                ...(config.cwd ? { cwd: config.cwd } : {}),
                title: `大管家验收（切换）：${config.projectName}`,
              });
            }
          }

          if (!synthRes.ok) break;
          stewardSynthesized = true;

          // Check if Steward requested follow-up subtasks
          const stdout = synthRes.job.stdout ?? "";
          if (config.autoFollowUp && round < MAX_STEWARD_FOLLOWUP_ROUNDS && stdout.includes("[")) {
            const parsedFollowUp = parseCopilotSquadPlanJson(stdout, stewardProvider);
            if (parsedFollowUp.ok && parsedFollowUp.subtasks.length > 0) {
              followUpRoundsExecuted += 1;
              await appendFollowUpSubtasksToNote(
                this.#deps.queue,
                this.#deps.textPort,
                config.targetNotePath,
                `${runId}-root`,
                parsedFollowUp.subtasks,
                runId,
                followUpRoundsExecuted,
                blockIds,
              );
              const followRes = await executeWaveBatch(parsedFollowUp.subtasks, handoffSummary);
              outcomes.push(...followRes);
              handoffSummary = [
                handoffSummary,
                ...followRes.map((o) => `- [FollowUp ${followUpRoundsExecuted}] ${o.title}: ${o.summary.slice(0, 180)}`),
              ].join("\n");
              continue;
            }
          }

          // Mark passing cards DONE when Steward approves
          if (/\bPASS\b|验收通过/i.test(stdout)) {
            for (const o of outcomes) {
              if (o.ok) {
                await updateTaskStatus(
                  this.#deps.queue,
                  this.#deps.textPort,
                  config.targetNotePath,
                  { blockId: o.blockId },
                  "DONE",
                );
              }
            }
          }
          break;
        }
      }
    } finally {
      if (checkInTimer) {
        clearInterval(checkInTimer);
        this.#timers.delete(checkInTimer);
      }
    }

    return Object.freeze({
      runId,
      completedWaves,
      outcomes: Object.freeze(outcomes),
      stewardSynthesized,
      followUpRoundsExecuted,
      failedCount: outcomes.filter((o) => !o.ok).length,
    });
  }
}
