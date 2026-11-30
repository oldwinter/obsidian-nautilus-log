import { Modal, type App } from "obsidian";
import {
  assignReadySquadRoles,
  detectBatchConflicts,
  getSquadPreset,
  parseCopilotSquadPlanJson,
  splitGoalBySquadTemplate,
  SQUAD_PRESETS,
  staggerConflictingSubtasks,
  type ProviderReadiness,
  type SquadSubtaskDraft,
} from "../../core/squad-planner";
import type { AgentProviderId, PermissionMode, SquadPresetId } from "../../core/v2-types";
import { kanbanNamespace, type KanbanMessages } from "../../editor/fractal-kanban";
import { createMessages } from "../../i18n/resolver";

export interface WorkbenchDispatchSubmission {
  readonly projectName: string;
  readonly cwd?: string;
  readonly targetNotePath: string;
  readonly goal: string;
  readonly presetId: SquadPresetId;
  readonly subtasks: readonly SquadSubtaskDraft[];
  readonly permissionMode: PermissionMode;
  readonly stewardEnabled: boolean;
  readonly stewardProvider: AgentProviderId;
  readonly autoFollowUp: boolean;
}

export interface WorkbenchModalMountOptions {
  readonly initialProjectName?: string;
  readonly initialCwd?: string;
  readonly initialTargetNotePath: string;
  readonly initialGoal?: string;
  readonly initialPresetId?: SquadPresetId;
  readonly readiness: readonly ProviderReadiness[];
  readonly locale?: string;
  readonly onCopilotPlan?: (goal: string, presetId: SquadPresetId) => Promise<string>;
  readonly onDispatchSquad: (submission: WorkbenchDispatchSubmission) => void | Promise<void>;
  readonly onCancel?: () => void;
}

/**
 * Pure DOM surface for the Multi-Agent Squad Workbench Modal (`M04`):
 * - Project name, workspace directory, target note, goal textarea
 * - 5 Squad Preset pills (`fullstack`, `debug-refactor`, `research-docs`, `deep-report`, `deep-writing`)
 * - Live role -> agent assignment cards + Steward checkbox + Auto-follow-up toggle
 * - `✨ AI 副驾拆解并配队` (with automatic JSON repair), `按小队快速拆分`, `+ 添加子任务`
 * - Conflict warning banner + one-click `一键错开批次` (`Batch 1/2/3`)
 * - `写入并并发派发 (N)`
 */
export function mountWorkbenchModalContent(
  container: HTMLElement,
  options: WorkbenchModalMountOptions,
): Readonly<{ destroy(): void }> {
  const doc = container.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;

  let projectName = options.initialProjectName ?? "Spiral Day";
  let cwd = options.initialCwd ?? "";
  let targetNotePath = options.initialTargetNotePath;
  let goal = options.initialGoal ?? "";
  let presetId: SquadPresetId = options.initialPresetId ?? "fullstack";
  let stewardEnabled = true;
  let autoFollowUp = true;
  let permissionMode: PermissionMode = "plan";
  let subtasks: SquadSubtaskDraft[] = [
    ...splitGoalBySquadTemplate(goal || projectName, presetId, options.readiness),
  ];
  let copilotError: string | undefined;

  container.classList.add("spiral-day-workbench-modal");

  const render = (): void => {
    container.replaceChildren();
    const preset = getSquadPreset(presetId);
    const assigned = assignReadySquadRoles(preset, options.readiness);
    const conflicts = detectBatchConflicts(subtasks);

    const heading = doc.createElement("h2");
    heading.className = "spiral-day-workbench-modal__title";
    heading.textContent = messages.t("kanban", "workbench.title");
    container.append(heading);

    // Top metadata fields
    const metaGrid = doc.createElement("div");
    metaGrid.className = "spiral-day-workbench-modal__meta";

    const addField = (
      labelKey: "workbench.projectLabel" | "workbench.folderLabel" | "workbench.targetNoteLabel",
      fieldId: string,
      value: string,
      onChange: (next: string) => void,
    ): void => {
      const wrap = doc.createElement("label");
      wrap.className = "spiral-day-workbench-modal__field";
      const span = doc.createElement("span");
      span.textContent = messages.t("kanban", labelKey);
      const input = doc.createElement("input");
      input.type = "text";
      input.dataset.workbenchField = fieldId;
      input.value = value;
      input.addEventListener("input", () => onChange(input.value));
      wrap.append(span, input);
      metaGrid.append(wrap);
    };

    addField("workbench.projectLabel", "projectName", projectName, (v) => {
      projectName = v;
    });
    addField("workbench.folderLabel", "cwd", cwd, (v) => {
      cwd = v;
    });
    addField("workbench.targetNoteLabel", "targetNotePath", targetNotePath, (v) => {
      targetNotePath = v;
    });
    container.append(metaGrid);

    // 5 Squad Preset Pills
    const presetSection = doc.createElement("div");
    presetSection.className = "spiral-day-workbench-modal__presets";
    const presetLabel = doc.createElement("div");
    presetLabel.className = "spiral-day-workbench-modal__section-label";
    presetLabel.textContent = messages.t("kanban", "workbench.presetsLabel");
    const presetRow = doc.createElement("div");
    presetRow.className = "spiral-day-workbench-modal__preset-row";
    for (const p of SQUAD_PRESETS) {
      const pill = doc.createElement("button");
      pill.type = "button";
      pill.className = "spiral-day-workbench-modal__preset-pill";
      pill.dataset.presetId = p.id;
      pill.dataset.active = String(presetId === p.id);
      pill.textContent = p.name;
      pill.title = p.description;
      pill.addEventListener("click", () => {
        presetId = p.id;
        subtasks = [...splitGoalBySquadTemplate(goal || projectName, presetId, options.readiness)];
        copilotError = undefined;
        render();
      });
      presetRow.append(pill);
    }
    presetSection.append(presetLabel, presetRow);
    container.append(presetSection);

    // Role -> Agent assignment cards
    const roleGrid = doc.createElement("div");
    roleGrid.className = "spiral-day-workbench-modal__roles";
    for (const role of assigned.roles) {
      const card = doc.createElement("div");
      card.className = "spiral-day-workbench-modal__role-card";
      card.dataset.roleId = role.roleId;
      card.dataset.provider = role.provider;
      card.textContent = `${role.roleName} → @${role.provider}`;
      roleGrid.append(card);
    }
    container.append(roleGrid);

    // Steward & Auto-follow-up toggles
    const stewardRow = doc.createElement("div");
    stewardRow.className = "spiral-day-workbench-modal__toggles";

    const stewardBtn = doc.createElement("button");
    stewardBtn.type = "button";
    stewardBtn.className = "spiral-day-workbench-modal__toggle-btn";
    stewardBtn.dataset.workbenchToggle = "steward";
    stewardBtn.dataset.active = String(stewardEnabled);
    stewardBtn.textContent = `${stewardEnabled ? "☑" : "☐"} ${messages.t("kanban", "workbench.stewardToggle")} (@${assigned.stewardProvider})`;
    stewardBtn.addEventListener("click", () => {
      stewardEnabled = !stewardEnabled;
      render();
    });

    const followBtn = doc.createElement("button");
    followBtn.type = "button";
    followBtn.className = "spiral-day-workbench-modal__toggle-btn";
    followBtn.dataset.workbenchToggle = "autoFollowUp";
    followBtn.dataset.active = String(autoFollowUp);
    followBtn.textContent = `${autoFollowUp ? "☑" : "☐"} ${messages.t("kanban", "workbench.autoFollowUpToggle")}`;
    followBtn.addEventListener("click", () => {
      autoFollowUp = !autoFollowUp;
      render();
    });

    stewardRow.append(stewardBtn, followBtn);
    container.append(stewardRow);

    // Goal textarea + Split actions
    const goalWrap = doc.createElement("div");
    goalWrap.className = "spiral-day-workbench-modal__goal";
    const goalInput = doc.createElement("textarea");
    goalInput.className = "spiral-day-workbench-modal__textarea";
    goalInput.dataset.workbenchField = "goal";
    goalInput.value = goal;
    goalInput.placeholder = messages.t("kanban", "workbench.goalPlaceholder");
    goalInput.addEventListener("input", () => {
      goal = goalInput.value;
    });

    const splitBtns = doc.createElement("div");
    splitBtns.className = "spiral-day-workbench-modal__split-actions";

    if (options.onCopilotPlan) {
      const aiBtn = doc.createElement("button");
      aiBtn.type = "button";
      aiBtn.className = "spiral-day-workbench-modal__btn";
      aiBtn.dataset.workbenchAction = "copilot-split";
      aiBtn.textContent = messages.t("kanban", "workbench.copilotSplit");
      aiBtn.addEventListener("click", () => {
        void (async () => {
          const raw = await options.onCopilotPlan?.(goal || projectName, presetId);
          if (!raw) return;
          const parsed = parseCopilotSquadPlanJson(raw, assigned.stewardProvider);
          if (parsed.ok) {
            subtasks = [...parsed.subtasks];
            copilotError = undefined;
          } else {
            copilotError = parsed.error ?? "Invalid Copilot plan JSON";
          }
          render();
        })();
      });
      splitBtns.append(aiBtn);
    }

    const tmplBtn = doc.createElement("button");
    tmplBtn.type = "button";
    tmplBtn.className = "spiral-day-workbench-modal__btn";
    tmplBtn.dataset.workbenchAction = "template-split";
    tmplBtn.textContent = messages.t("kanban", "workbench.templateSplit");
    tmplBtn.addEventListener("click", () => {
      subtasks = [...splitGoalBySquadTemplate(goal || projectName, presetId, options.readiness)];
      copilotError = undefined;
      render();
    });

    const addBtn = doc.createElement("button");
    addBtn.type = "button";
    addBtn.className = "spiral-day-workbench-modal__btn";
    addBtn.dataset.workbenchAction = "add-subtask";
    addBtn.textContent = messages.t("kanban", "workbench.addSubtask");
    addBtn.addEventListener("click", () => {
      subtasks = [
        ...subtasks,
        Object.freeze({
          id: `sub-${subtasks.length + 1}`,
          title: `新增子任务 ${subtasks.length + 1}`,
          roleId: "custom",
          provider: assigned.stewardProvider,
          batch: 1 as const,
          touchPaths: Object.freeze([]),
        }),
      ];
      render();
    });

    splitBtns.append(tmplBtn, addBtn);
    goalWrap.append(goalInput, splitBtns);
    container.append(goalWrap);

    if (copilotError) {
      const errBanner = doc.createElement("div");
      errBanner.className = "spiral-day-workbench-modal__warning";
      errBanner.textContent = copilotError;
      container.append(errBanner);
    }

    // Conflict warning & one-click stagger
    if (conflicts.length > 0) {
      const warn = doc.createElement("div");
      warn.className = "spiral-day-workbench-modal__warning";
      warn.dataset.conflictCount = String(conflicts.length);
      const txt = doc.createElement("span");
      txt.textContent = messages.t("kanban", "workbench.conflictWarning", { count: conflicts.length });
      const staggerBtn = doc.createElement("button");
      staggerBtn.type = "button";
      staggerBtn.className = "spiral-day-workbench-modal__btn";
      staggerBtn.dataset.workbenchAction = "stagger";
      staggerBtn.textContent = messages.t("kanban", "workbench.staggerAction");
      staggerBtn.addEventListener("click", () => {
        subtasks = [...staggerConflictingSubtasks(subtasks)];
        render();
      });
      warn.append(txt, staggerBtn);
      container.append(warn);
    }

    // Subtasks list
    const list = doc.createElement("ul");
    list.className = "spiral-day-workbench-modal__subtasks";
    subtasks.forEach((sub, idx) => {
      const li = doc.createElement("li");
      li.className = "spiral-day-workbench-modal__subtask-row";
      li.dataset.subtaskId = sub.id;
      li.dataset.batch = String(sub.batch);

      const batchBadge = doc.createElement("span");
      batchBadge.className = "spiral-day-kanban__batch-badge";
      batchBadge.textContent = `B${sub.batch}`;

      const agentChip = doc.createElement("span");
      agentChip.className = "spiral-day-kanban__agent-chip";
      agentChip.textContent = `@${sub.provider}`;

      const titleIn = doc.createElement("input");
      titleIn.type = "text";
      titleIn.className = "spiral-day-workbench-modal__subtask-input";
      titleIn.value = sub.title;
      titleIn.addEventListener("input", () => {
        subtasks[idx] = Object.freeze({ ...sub, title: titleIn.value });
      });

      const removeBtn = doc.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "spiral-day-workbench-modal__remove-btn";
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", () => {
        subtasks = subtasks.filter((item) => item.id !== sub.id);
        render();
      });

      li.append(batchBadge, agentChip, titleIn, removeBtn);
      list.append(li);
    });
    container.append(list);

    // Footer dispatch button
    const footer = doc.createElement("div");
    footer.className = "spiral-day-workbench-modal__footer";

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "spiral-day-workbench-modal__btn";
    cancelBtn.dataset.workbenchAction = "cancel";
    cancelBtn.textContent = messages.t("kanban", "dispatch.cancel");
    cancelBtn.addEventListener("click", () => options.onCancel?.());

    const dispatchBtn = doc.createElement("button");
    dispatchBtn.type = "button";
    dispatchBtn.className = "spiral-day-workbench-modal__btn spiral-day-workbench-modal__btn--primary";
    dispatchBtn.dataset.workbenchAction = "dispatch-all";
    dispatchBtn.textContent = messages.t("kanban", "workbench.dispatchAll", {
      count: subtasks.length,
    });
    dispatchBtn.addEventListener("click", () => {
      if (subtasks.length === 0) return;
      void options.onDispatchSquad(
        Object.freeze({
          projectName: projectName.trim() || "Untitled Project",
          ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
          targetNotePath: targetNotePath.trim() || options.initialTargetNotePath,
          goal: goal.trim() || projectName.trim() || "Squad Run",
          presetId,
          subtasks: Object.freeze([...subtasks]),
          permissionMode,
          stewardEnabled,
          stewardProvider: assigned.stewardProvider,
          autoFollowUp,
        }),
      );
    });

    footer.append(cancelBtn, dispatchBtn);
    container.append(footer);
  };

  render();

  return Object.freeze({
    destroy() {
      container.replaceChildren();
      container.classList.remove("spiral-day-workbench-modal");
    },
  });
}

export class WorkbenchModal extends Modal {
  readonly #options: WorkbenchModalMountOptions;
  #handle: Readonly<{ destroy(): void }> | undefined;

  constructor(app: App, options: WorkbenchModalMountOptions) {
    super(app);
    this.#options = options;
  }

  override onOpen(): void {
    this.#handle = mountWorkbenchModalContent(this.contentEl, {
      ...this.#options,
      onCancel: () => {
        this.#options.onCancel?.();
        this.close();
      },
      onDispatchSquad: async (submission) => {
        await this.#options.onDispatchSquad(submission);
        this.close();
      },
    });
  }

  override onClose(): void {
    this.#handle?.destroy();
    this.#handle = undefined;
  }
}
