import { normalizeProviderId } from "./grammar-v2";
import type { AgentProviderId, SquadPresetId } from "./v2-types";

export interface SquadRoleSpec {
  readonly roleId: string;
  readonly roleName: string;
  readonly preferredProviders: readonly AgentProviderId[];
  readonly defaultTaskTemplate: string;
  readonly defaultTouchPaths: readonly string[];
}

export interface SquadPreset {
  readonly id: SquadPresetId;
  readonly name: string;
  readonly description: string;
  readonly roles: readonly SquadRoleSpec[];
  readonly defaultStewardOrder: readonly AgentProviderId[];
}

export interface ProviderReadiness {
  readonly provider: AgentProviderId;
  readonly installed: boolean;
  readonly rateLimited?: boolean;
}

export interface AssignedSquadRole {
  readonly roleId: string;
  readonly roleName: string;
  readonly provider: AgentProviderId;
  readonly fallbackUsed: boolean;
}

export interface SquadSubtaskDraft {
  readonly id: string;
  readonly title: string;
  readonly roleId: string;
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly batch: 1 | 2 | 3;
  readonly touchPaths: readonly string[];
  readonly instructions?: string;
}

export interface BatchConflict {
  readonly batch: 1 | 2 | 3;
  readonly taskAId: string;
  readonly taskBId: string;
  readonly overlappingPath: string;
}

export const SQUAD_PRESETS: readonly SquadPreset[] = Object.freeze<readonly SquadPreset[]>([
  Object.freeze({
    id: "fullstack",
    name: "全栈开发小队",
    description: "架构与后端、前端交互、测试验证并行推进",
    roles: Object.freeze<readonly SquadRoleSpec[]>([
      Object.freeze({
        roleId: "backend",
        roleName: "核心与后端",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["codex", "claude", "deepseek-harness"]),
        defaultTaskTemplate: "核心数据模型与后端逻辑",
        defaultTouchPaths: Object.freeze(["src/core/", "src/runtime/"]),
      }),
      Object.freeze({
        roleId: "frontend",
        roleName: "前端与交互",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["antigravity", "claude", "cursor"]),
        defaultTaskTemplate: "界面组件与交互体验",
        defaultTouchPaths: Object.freeze(["src/ui/", "styles/"]),
      }),
      Object.freeze({
        roleId: "qa",
        roleName: "测试与回归",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["claude", "codex", "gemini-cli"]),
        defaultTaskTemplate: "自动化测试与边界验证",
        defaultTouchPaths: Object.freeze(["tests/"]),
      }),
    ]),
    defaultStewardOrder: Object.freeze<readonly AgentProviderId[]>(["claude", "codex", "antigravity"]),
  }),
  Object.freeze({
    id: "debug-refactor",
    name: "排错重构小队",
    description: "根因定位、最小化重构、回归防线协同",
    roles: Object.freeze<readonly SquadRoleSpec[]>([
      Object.freeze({
        roleId: "diagnose",
        roleName: "根因诊断",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["claude", "codex", "deepseek-harness"]),
        defaultTaskTemplate: "复现路径与根因诊断",
        defaultTouchPaths: Object.freeze(["src/"]),
      }),
      Object.freeze({
        roleId: "refactor",
        roleName: "代码重构",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["codex", "claude", "cursor"]),
        defaultTaskTemplate: "实施重构并清理技术债",
        defaultTouchPaths: Object.freeze(["src/"]),
      }),
      Object.freeze({
        roleId: "regression",
        roleName: "回归测试",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["gemini-cli", "claude", "codex"]),
        defaultTaskTemplate: "补充回归用例与压力验证",
        defaultTouchPaths: Object.freeze(["tests/"]),
      }),
    ]),
    defaultStewardOrder: Object.freeze<readonly AgentProviderId[]>(["claude", "codex"]),
  }),
  Object.freeze({
    id: "research-docs",
    name: "调研与文档小队",
    description: "多源技术调研、架构梳理、规范文档编写",
    roles: Object.freeze<readonly SquadRoleSpec[]>([
      Object.freeze({
        roleId: "researcher",
        roleName: "资料调研",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["gemini-cli", "antigravity", "claude"]),
        defaultTaskTemplate: "收集权威资料与竞品方案",
        defaultTouchPaths: Object.freeze(["docs/research/"]),
      }),
      Object.freeze({
        roleId: "writer",
        roleName: "文档撰稿",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["claude", "kimi-code", "qwenwork"]),
        defaultTaskTemplate: "撰写结构化设计文档与示例",
        defaultTouchPaths: Object.freeze(["docs/"]),
      }),
    ]),
    defaultStewardOrder: Object.freeze<readonly AgentProviderId[]>(["claude", "gemini-cli"]),
  }),
  Object.freeze({
    id: "deep-report",
    name: "深度研报小队",
    description: "数据实证、交叉校验、深度洞察汇总",
    roles: Object.freeze<readonly SquadRoleSpec[]>([
      Object.freeze({
        roleId: "analyst",
        roleName: "数据分析",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["codex", "deepseek-harness", "claude"]),
        defaultTaskTemplate: "量化拆解与数据核验",
        defaultTouchPaths: Object.freeze(["reports/data/"]),
      }),
      Object.freeze({
        roleId: "critic",
        roleName: "反方审校",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["claude", "gemini-cli", "codex"]),
        defaultTaskTemplate: "反证挑战与逻辑漏洞审校",
        defaultTouchPaths: Object.freeze(["reports/review/"]),
      }),
      Object.freeze({
        roleId: "editor",
        roleName: "成稿整合",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["kimi-code", "claude", "antigravity"]),
        defaultTaskTemplate: "整合结论输出最终研报",
        defaultTouchPaths: Object.freeze(["reports/final/"]),
      }),
    ]),
    defaultStewardOrder: Object.freeze<readonly AgentProviderId[]>(["claude", "codex"]),
  }),
  Object.freeze({
    id: "deep-writing",
    name: "深度写作小队",
    description: "提纲企划、初稿打磨、去 AI 味润色",
    roles: Object.freeze<readonly SquadRoleSpec[]>([
      Object.freeze({
        roleId: "outline",
        roleName: "结构企划",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["claude", "kimi-code", "antigravity"]),
        defaultTaskTemplate: "确定核心观点与章节骨架",
        defaultTouchPaths: Object.freeze(["drafts/outline.md"]),
      }),
      Object.freeze({
        roleId: "draft",
        roleName: "正文撰写",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["claude", "doubao-work", "qwenwork"]),
        defaultTaskTemplate: "展开案例与核心论证段落",
        defaultTouchPaths: Object.freeze(["drafts/body.md"]),
      }),
      Object.freeze({
        roleId: "polish",
        roleName: "去套话润色",
        preferredProviders: Object.freeze<readonly AgentProviderId[]>(["codex", "claude", "kimi-code"]),
        defaultTaskTemplate: "压缩冗余并增强节奏感",
        defaultTouchPaths: Object.freeze(["drafts/final.md"]),
      }),
    ]),
    defaultStewardOrder: Object.freeze<readonly AgentProviderId[]>(["claude", "kimi-code"]),
  }),
]);

export function getSquadPreset(presetId: SquadPresetId): SquadPreset {
  return SQUAD_PRESETS.find((p) => p.id === presetId) ?? SQUAD_PRESETS[0]!;
}

/**
 * Selects healthy installed providers for every role in a preset, skipping uninstalled CLIs
 * and rate-limited agents automatically.
 */
export function assignReadySquadRoles(
  preset: SquadPreset,
  readiness: readonly ProviderReadiness[],
): Readonly<{
  readonly roles: readonly AssignedSquadRole[];
  readonly stewardProvider: AgentProviderId;
  readonly healthyProviders: readonly AgentProviderId[];
}> {
  const healthy = readiness
    .filter((r) => r.installed && !r.rateLimited)
    .map((r) => r.provider);
  const healthySet = new Set(healthy);

  const pickProvider = (preferred: readonly AgentProviderId[]): { provider: AgentProviderId; fallbackUsed: boolean } => {
    for (let i = 0; i < preferred.length; i += 1) {
      const candidate = preferred[i]!;
      if (healthySet.has(candidate)) {
        return { provider: candidate, fallbackUsed: i > 0 };
      }
    }
    if (healthy.length > 0) {
      return { provider: healthy[0]!, fallbackUsed: true };
    }
    return { provider: preferred[0] ?? "claude", fallbackUsed: true };
  };

  const roles = preset.roles.map((role) => {
    const picked = pickProvider(role.preferredProviders);
    return Object.freeze({
      roleId: role.roleId,
      roleName: role.roleName,
      provider: picked.provider,
      fallbackUsed: picked.fallbackUsed,
    });
  });

  const stewardProvider = pickProvider(preset.defaultStewardOrder).provider;
  return Object.freeze({
    roles: Object.freeze(roles),
    stewardProvider,
    healthyProviders: Object.freeze(healthy),
  });
}

/**
 * Deterministic template splitter (`按小队快速拆分`) that turns a project goal into
 * ready-to-dispatch subtasks with automatic conflict staggering.
 */
export function splitGoalBySquadTemplate(
  goal: string,
  presetId: SquadPresetId,
  readiness: readonly ProviderReadiness[],
): readonly SquadSubtaskDraft[] {
  const preset = getSquadPreset(presetId);
  const assigned = assignReadySquadRoles(preset, readiness);
  const trimmedGoal = goal.trim() || "项目目标";

  const drafts: SquadSubtaskDraft[] = preset.roles.map((role, index) => {
    const assignedRole = assigned.roles[index]!;
    return Object.freeze({
      id: `sub-${index + 1}`,
      title: `${role.roleName}：${trimmedGoal}（${role.defaultTaskTemplate}）`,
      roleId: role.roleId,
      provider: assignedRole.provider,
      batch: 1 as const,
      touchPaths: role.defaultTouchPaths,
    });
  });

  return staggerConflictingSubtasks(drafts);
}

function normalizeTouchPath(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
}

function pathsOverlap(left: string, right: string): boolean {
  const a = normalizeTouchPath(left);
  const b = normalizeTouchPath(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const aDir = a.endsWith("/") ? a : `${a}/`;
  const bDir = b.endsWith("/") ? b : `${b}/`;
  return b.startsWith(aDir) || a.startsWith(bDir);
}

/**
 * Pre-flight shared-file/directory overlap conflict detector across tasks in the same batch.
 */
export function detectBatchConflicts(
  subtasks: readonly SquadSubtaskDraft[],
): readonly BatchConflict[] {
  const conflicts: BatchConflict[] = [];
  for (let i = 0; i < subtasks.length; i += 1) {
    const left = subtasks[i]!;
    for (let j = i + 1; j < subtasks.length; j += 1) {
      const right = subtasks[j]!;
      if (left.batch !== right.batch) continue;
      let overlapPath: string | undefined;
      for (const lp of left.touchPaths) {
        for (const rp of right.touchPaths) {
          if (pathsOverlap(lp, rp)) {
            overlapPath = lp.length <= rp.length ? lp : rp;
            break;
          }
        }
        if (overlapPath) break;
      }
      if (overlapPath) {
        conflicts.push(
          Object.freeze({
            batch: left.batch,
            taskAId: left.id,
            taskBId: right.id,
            overlappingPath: overlapPath,
          }),
        );
      }
    }
  }
  return Object.freeze(conflicts);
}

/**
 * One-click stagger: greedily moves conflicting same-batch tasks into `Batch 1 / Batch 2 / Batch 3`.
 */
export function staggerConflictingSubtasks(
  subtasks: readonly SquadSubtaskDraft[],
): readonly SquadSubtaskDraft[] {
  const batches: Array<SquadSubtaskDraft[]> = [[], [], []];
  const result: SquadSubtaskDraft[] = [];

  for (const task of subtasks) {
    let chosen: 1 | 2 | 3 = 1;
    for (const candidateBatch of [1, 2, 3] as const) {
      const members = batches[candidateBatch - 1]!;
      const hasConflict = members.some((existing) =>
        existing.touchPaths.some((ep) => task.touchPaths.some((tp) => pathsOverlap(ep, tp))),
      );
      if (!hasConflict) {
        chosen = candidateBatch;
        break;
      }
      chosen = 3;
    }
    const updated = Object.freeze({ ...task, batch: chosen });
    batches[chosen - 1]!.push(updated);
    result.push(updated);
  }
  return Object.freeze(result);
}

export interface ParsedPlannerJsonResult {
  readonly ok: boolean;
  readonly repaired: boolean;
  readonly subtasks: readonly SquadSubtaskDraft[];
  readonly error?: string;
}

/**
 * Attempts deterministic repair on noisy LLM JSON output (strips Markdown code fences,
 * extracts outer `[...]` / `{...}`, removes trailing commas & single-line comments).
 */
export function repairPlannerJson(raw: string): string {
  let cleaned = raw.trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fenceMatch?.[1]) cleaned = fenceMatch[1].trim();
  // Strip single-line // comments outside strings heuristically
  cleaned = cleaned.replace(/^[ \t]*\/\/.*$/gm, "");
  // Extract outermost JSON array or object
  const firstArr = cleaned.indexOf("[");
  const firstObj = cleaned.indexOf("{");
  const start =
    firstArr >= 0 && (firstObj < 0 || firstArr < firstObj) ? firstArr : firstObj;
  if (start > 0) cleaned = cleaned.slice(start);
  const lastClose = Math.max(cleaned.lastIndexOf("]"), cleaned.lastIndexOf("}"));
  if (lastClose >= 0 && lastClose + 1 < cleaned.length) {
    cleaned = cleaned.slice(0, lastClose + 1);
  }
  // Remove trailing commas before `}` or `]`
  cleaned = cleaned.replace(/,(\s*[}\]])/g, "$1");
  return cleaned.trim();
}

/**
 * Parses AI Copilot squad plan JSON with automatic JSON repair retry (`repairPlannerJson`).
 */
export function parseCopilotSquadPlanJson(
  raw: string,
  defaultProvider: AgentProviderId = "claude",
): ParsedPlannerJsonResult {
  let parsed: unknown;
  let repaired = false;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(repairPlannerJson(raw));
      repaired = true;
    } catch (error) {
      return Object.freeze({
        ok: false,
        repaired: true,
        subtasks: Object.freeze([]),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { subtasks?: unknown }).subtasks)
      ? ((parsed as { subtasks: unknown[] }).subtasks)
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { tasks?: unknown }).tasks)
        ? ((parsed as { tasks: unknown[] }).tasks)
        : undefined;

  if (!list || list.length === 0) {
    return Object.freeze({
      ok: false,
      repaired,
      subtasks: Object.freeze([]),
      error: "No subtasks array found in Copilot JSON plan",
    });
  }

  const subtasks: SquadSubtaskDraft[] = [];
  list.forEach((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    if (!title) return;
    const rawProv = typeof rec.provider === "string"
      ? rec.provider
      : typeof rec.agent === "string"
        ? rec.agent
        : defaultProvider;
    const rawBatch = typeof rec.batch === "number" ? rec.batch : 1;
    const batch: 1 | 2 | 3 = rawBatch === 2 ? 2 : rawBatch === 3 ? 3 : 1;
    const touchPaths = Array.isArray(rec.touchPaths)
      ? rec.touchPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : Array.isArray(rec.files)
        ? rec.files.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : [];
    const roleId = typeof rec.roleId === "string" && rec.roleId.trim() ? rec.roleId.trim() : `role-${index + 1}`;
    const instructions = typeof rec.instructions === "string" ? rec.instructions.trim() : undefined;

    subtasks.push(
      Object.freeze({
        id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `sub-${index + 1}`,
        title,
        roleId,
        provider: normalizeProviderId(rawProv),
        batch,
        touchPaths: Object.freeze(touchPaths),
        ...(instructions ? { instructions } : {}),
      }),
    );
  });

  if (subtasks.length === 0) {
    return Object.freeze({
      ok: false,
      repaired,
      subtasks: Object.freeze([]),
      error: "Copilot JSON contained no valid subtask titles",
    });
  }

  return Object.freeze({
    ok: true,
    repaired,
    subtasks: Object.freeze(subtasks),
  });
}
