import { redactText } from "../../core/redactor";
import type {
  AgentProviderId,
  DispatchDestination,
  EffortLevel,
  PermissionMode,
} from "../../core/v2-types";
import type { BlockWriteQueue, JournalTextPort } from "../../workspace/block-write-queue";
import type { ComposedDispatchContext } from "./context-composer";

export const DEFAULT_DISPATCH_DRAFT_FOLDER = "Agent Deck/派发";

export interface PromptDraftInput {
  readonly context: ComposedDispatchContext;
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly permissionMode: PermissionMode;
  readonly destination: DispatchDestination;
  readonly cwd?: string;
  readonly customInstructions?: string;
  readonly draftFolder?: string;
  readonly nowEpochMs?: number;
}

export interface MaterializedPromptDraft {
  readonly draftPath: string;
  readonly content: string;
  readonly written: boolean;
}

function slugify(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 44);
  return cleaned || "dispatch";
}

function formatLocalDraftStamp(epochMs: number): string {
  const d = new Date(epochMs);
  const yyyy = String(d.getFullYear()).padStart(4, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}-${min}`;
}

export function buildPromptDraftPath(
  title: string,
  draftFolder = DEFAULT_DISPATCH_DRAFT_FOLDER,
  nowEpochMs = Date.now(),
): string {
  const stamp = formatLocalDraftStamp(nowEpochMs);
  return `${draftFolder.replace(/\/+$/, "")}/${stamp}-${slugify(title)}.md`;
}

/**
 * Renders the human-editable dispatch prompt draft ("发送时以草稿文件为准").
 */
export function renderPromptDraftMarkdown(input: PromptDraftInput): string {
  const { context } = input;
  const cwd = input.cwd ?? context.resolvedCwd ?? "";
  const lines: string[] = [
    "---",
    `provider: ${input.provider}`,
    ...(input.model ? [`model: ${input.model}`] : []),
    ...(input.effort ? [`effort: ${input.effort}`] : []),
    `mode: ${input.permissionMode}`,
    `destination: ${input.destination}`,
    ...(cwd ? [`cwd: ${cwd}`] : []),
    `source: ${context.sourcePath}#L${context.taskLineNumber + 1}`,
    ...(context.blockId ? [`block_id: ${context.blockId}`] : []),
    "---",
    "",
    `# 派发任务：${context.taskTitle}`,
    "",
  ];

  if (context.parentBreadcrumbs.length > 0) {
    lines.push(`> 上级路径：${context.parentBreadcrumbs.join(" / ")}`, "");
  }

  const parentContextBlocks = context.parentContextBlocks ?? [];
  if (parentContextBlocks.length > 0) {
    lines.push("## 上级任务上下文 (Parent Context)");
    let lastLabel: string | undefined;
    for (const block of parentContextBlocks) {
      if (block.label !== lastLabel) {
        lines.push("", `### ${block.label}`);
        lastLabel = block.label;
      }
      const prefix = block.kind === "note" ? "备注" : block.kind === "conclusion" ? "结论" : "会话";
      lines.push(`- ${prefix}：${redactText(block.content)}`);
    }
    lines.push("");
  }

  if (context.skippedPrivateCount > 0) {
    lines.push(`> 隐私过滤：已跳过 ${context.skippedPrivateCount} 篇 private 笔记`, "");
  }

  lines.push("## 任务目标", context.taskTitle);
  if (context.inlineProgressHint) {
    lines.push("", `**续做提示**：${context.inlineProgressHint}`);
  }
  if (context.childBlocks.length > 0) {
    lines.push("", "### 关联子项", ...context.childBlocks.map((b) => `- ${b.replace(/^[-+*]\s+/, "")}`));
  }
  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push("", "### 补充说明", input.customInstructions.trim());
  }

  if (context.mountedSkills.length > 0) {
    lines.push("", "## 已挂载技能");
    for (const skill of context.mountedSkills) {
      lines.push(`### [[${skill.link}|${skill.title}]]`, redactText(skill.body), "");
    }
  }

  if (context.injectedMemories.length > 0) {
    lines.push("", "## 相关历史记忆");
    for (const mem of context.injectedMemories) {
      const src = mem.sourceLink ? `（来源：${mem.sourceLink}）` : "";
      lines.push(`- **${mem.title}**${src}：${redactText(mem.body).slice(0, 240)}`);
    }
  }

  if (context.referencedNotes.length > 0) {
    lines.push("", "## 参考上下文（已脱敏）");
    for (const ref of context.referencedNotes) {
      lines.push(`### ${ref.path}`, redactText(ref.excerpt), "");
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Materializes the editable draft Markdown note under `Agent Deck/派发/<slug>.md` via `BlockWriteQueue`.
 */
export async function materializePromptDraft(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  input: PromptDraftInput,
): Promise<MaterializedPromptDraft> {
  const draftPath = buildPromptDraftPath(
    input.context.taskTitle,
    input.draftFolder ?? DEFAULT_DISPATCH_DRAFT_FOLDER,
    input.nowEpochMs,
  );
  const content = renderPromptDraftMarkdown(input);
  const written = await queue.enqueue(draftPath, async () => {
    const existing = await port.read(draftPath);
    if (existing === undefined) {
      if (!port.create) return false;
      const res = await port.create(draftPath, content);
      return res.ok;
    }
    const res = await port.write(draftPath, existing, content);
    return res.ok;
  });
  return Object.freeze({ draftPath, content, written });
}
