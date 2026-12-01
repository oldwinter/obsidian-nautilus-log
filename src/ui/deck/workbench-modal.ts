import { Modal, type App } from "obsidian";
import { isPlausibleWorkspaceDirPath } from "../../agent-deck/collectors/providers/provider-helpers";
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
  readonly recentFolders?: readonly string[];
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
const EN_SQUAD_PRESET_LABELS: Readonly<Record<SquadPresetId, Readonly<{ name: string; description: string }>>> = Object.freeze({
  fullstack: Object.freeze({ name: "Fullstack Squad", description: "Parallel architecture/backend, UI/UX, and QA regression" }),
  "debug-refactor": Object.freeze({ name: "Debug & Refactor Squad", description: "Root-cause diagnosis, minimal refactor, and regression tests" }),
  "research-docs": Object.freeze({ name: "Research & Docs Squad", description: "Primary-source technical research and structured documentation" }),
  "deep-report": Object.freeze({ name: "Deep Report Squad", description: "Quantitative analysis, adversarial review, and final synthesis" }),
  "deep-writing": Object.freeze({ name: "Deep Writing Squad", description: "Structural outlining, drafting, and editorial polish" }),
});

const EN_ROLE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  backend: "Core & Backend",
  frontend: "Frontend & UI",
  qa: "Testing & QA",
  diagnose: "Root-Cause Diagnosis",
  refactor: "Code Refactor",
  regression: "Regression Suite",
  researcher: "Research",
  writer: "Technical Writing",
  analyst: "Data Analysis",
  critic: "Adversarial Review",
  editor: "Final Synthesis",
  outline: "Structure & Outline",
  draft: "Drafting",
  polish: "Editorial Polish",
});

export function mountWorkbenchModalContent(
  container: HTMLElement,
  options: WorkbenchModalMountOptions,
): Readonly<{ destroy(): void }> {
  const doc = container.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;

  const safeRecentFolders = (options.recentFolders ?? []).filter((f) =>
    isPlausibleWorkspaceDirPath(f),
  );
  let projectName = options.initialProjectName?.trim() || "Spiral Day";
  let cwd = (isPlausibleWorkspaceDirPath(options.initialCwd) ? options.initialCwd : undefined)
    ?? safeRecentFolders[0]
    ?? "";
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
  let copilotInFlight = false;
  let submitting = false;
  let destroyed = false;
  let nextSubtaskSeq = 1;

  const bumpSubtaskSeq = (list: readonly SquadSubtaskDraft[]): void => {
    let maxSeen = Math.max(nextSubtaskSeq - 1, list.length);
    for (const item of list) {
      const m = /^sub-(\d+)$/.exec(item.id);
      if (m?.[1]) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed) && parsed > maxSeen) maxSeen = parsed;
      }
    }
    nextSubtaskSeq = maxSeen + 1;
  };
  bumpSubtaskSeq(subtasks);

  container.classList.add("spiral-day-workbench-modal");

  const render = (): void => {
    if (destroyed) return;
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
      placeholder?: string,
    ): HTMLInputElement => {
      const wrap = doc.createElement("label");
      wrap.className = "spiral-day-workbench-modal__field";
      const span = doc.createElement("span");
      span.textContent = messages.t("kanban", labelKey);
      const input = doc.createElement("input");
      input.type = "text";
      input.dataset.workbenchField = fieldId;
      input.value = value;
      if (placeholder) input.placeholder = placeholder;
      input.addEventListener("input", () => onChange(input.value));
      wrap.append(span, input);
      metaGrid.append(wrap);
      return input;
    };

    addField("workbench.projectLabel", "projectName", projectName, (v) => {
      projectName = v;
    });
    const cwdInput = addField(
      "workbench.folderLabel",
      "cwd",
      cwd,
      (v) => {
        cwd = v;
      },
      messages.t("kanban", "workbench.workspacePlaceholder"),
    );
    addField("workbench.targetNoteLabel", "targetNotePath", targetNotePath, (v) => {
      targetNotePath = v;
    });
    container.append(metaGrid);

    if (safeRecentFolders.length > 0) {
      const chips = doc.createElement("div");
      chips.className = "spiral-day-dispatch-modal__folder-chips";
      for (const recent of safeRecentFolders.slice(0, 4)) {
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.className = "spiral-day-dispatch-modal__chip";
        chip.textContent = recent;
        chip.addEventListener("click", () => {
          cwd = recent;
          cwdInput.value = recent;
        });
        chips.append(chip);
      }
      container.append(chips);
    }

    // 5 Squad Preset Pills
    const presetSection = doc.createElement("div");
    presetSection.className = "spiral-day-workbench-modal__presets";
    const presetLabel = doc.createElement("div");
    presetLabel.className = "spiral-day-workbench-modal__section-label";
    presetLabel.textContent = messages.t("kanban", "workbench.presetsLabel");
    const presetRow = doc.createElement("div");
    presetRow.className = "spiral-day-workbench-modal__preset-row";
    const isEn = messages.locale.toLowerCase().startsWith("en");
    for (const p of SQUAD_PRESETS) {
      const pill = doc.createElement("button");
      pill.type = "button";
      pill.className = "spiral-day-workbench-modal__preset-pill";
      pill.dataset.presetId = p.id;
      pill.dataset.active = String(presetId === p.id);
      const enPreset = isEn ? EN_SQUAD_PRESET_LABELS[p.id] : undefined;
      pill.textContent = enPreset?.name ?? p.name;
      pill.title = enPreset?.description ?? p.description;
      pill.addEventListener("click", () => {
        presetId = p.id;
        subtasks = [...splitGoalBySquadTemplate(goal || projectName, presetId, options.readiness)];
        bumpSubtaskSeq(subtasks);
        copilotError = undefined;
        render();
      });
      presetRow.append(pill);
    }
    presetSection.append(presetLabel, presetRow);
    container.append(presetSection);

    const providerChoices: AgentProviderId[] = [
      ...new Set<AgentProviderId>([
        ...options.readiness.filter((r) => r.installed).map((r) => r.provider),
        ...options.readiness.map((r) => r.provider),
        "claude",
        "codex",
        "antigravity",
        "gemini-cli",
        "deepseek-harness",
      ]),
    ];

    // Role -> Agent assignment cards (with per-role provider dropdown)
    const roleGrid = doc.createElement("div");
    roleGrid.className = "spiral-day-workbench-modal__roles";
    for (const role of assigned.roles) {
      const card = doc.createElement("div");
      card.className = "spiral-day-workbench-modal__role-card";
      card.dataset.roleId = role.roleId;
      const roleSub = subtasks.find((s) => s.roleId === role.roleId);
      const currentProvider = roleSub?.provider ?? role.provider;
      card.dataset.provider = currentProvider;

      const roleLabel = doc.createElement("span");
      roleLabel.className = "spiral-day-workbench-modal__role-name";
      roleLabel.textContent = `${(isEn ? EN_ROLE_LABELS[role.roleId] : undefined) ?? role.roleName} →`;

      const roleSel = doc.createElement("select");
      roleSel.className = "spiral-day-workbench-modal__role-select";
      roleSel.dataset.roleSelect = role.roleId;
      for (const pid of providerChoices) {
        const opt = doc.createElement("option");
        opt.value = pid;
        opt.textContent = `@${pid}`;
        roleSel.append(opt);
      }
      roleSel.value = currentProvider;
      roleSel.addEventListener("change", () => {
        const nextProvider = roleSel.value as AgentProviderId;
        subtasks = subtasks.map((s) =>
          s.roleId === role.roleId ? Object.freeze({ ...s, provider: nextProvider }) : s,
        );
        render();
      });

      card.append(roleLabel, roleSel);
      roleGrid.append(card);
    }
    container.append(roleGrid);

    // Work / Permission Mode 4-segment bar (`Plan | Auto | Accept edits | Manual`)
    const modeRow = doc.createElement("div");
    modeRow.className = "spiral-day-workbench-modal__mode-row";
    const modeLabel = doc.createElement("span");
    modeLabel.className = "spiral-day-workbench-modal__section-label";
    modeLabel.textContent = messages.t("kanban", "workbench.modeLabel");
    const modeSeg = doc.createElement("div");
    modeSeg.className = "spiral-day-workbench-modal__mode-seg";
    const modes: readonly [PermissionMode, "dispatch.modePlan" | "dispatch.modeAuto" | "dispatch.modeAcceptEdits" | "dispatch.modeManual"][] = [
      ["plan", "dispatch.modePlan"],
      ["auto", "dispatch.modeAuto"],
      ["accept-edits", "dispatch.modeAcceptEdits"],
      ["manual", "dispatch.modeManual"],
    ];
    for (const [m, key] of modes) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "spiral-day-workbench-modal__mode-btn";
      btn.dataset.permissionMode = m;
      btn.dataset.active = String(permissionMode === m);
      btn.textContent = messages.t("kanban", key);
      btn.addEventListener("click", () => {
        permissionMode = m;
        render();
      });
      modeSeg.append(btn);
    }
    modeRow.append(modeLabel, modeSeg);
    container.append(modeRow);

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
      aiBtn.disabled = copilotInFlight;
      aiBtn.textContent = copilotInFlight
        ? messages.t("kanban", "workbench.aiBusy")
        : messages.t("kanban", "workbench.copilotSplit");
      aiBtn.addEventListener("click", () => {
        if (copilotInFlight || destroyed) return;
        copilotInFlight = true;
        copilotError = undefined;
        render();
        void (async () => {
          try {
            const raw = await options.onCopilotPlan?.(goal || projectName, presetId);
            if (destroyed) return;
            if (raw && raw.trim().length > 0) {
              const parsed = parseCopilotSquadPlanJson(raw, assigned.stewardProvider);
              if (parsed.ok) {
                subtasks = [...parsed.subtasks];
                bumpSubtaskSeq(subtasks);
                copilotError = undefined;
              } else {
                copilotError = parsed.error ?? "Invalid Copilot plan JSON";
              }
            } else {
              copilotError = messages.t("kanban", "workbench.aiUnavailable");
            }
          } catch (error) {
            if (destroyed) return;
            copilotError = error instanceof Error ? error.message : String(error);
          } finally {
            copilotInFlight = false;
            if (!destroyed) render();
          }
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
      bumpSubtaskSeq(subtasks);
      copilotError = undefined;
      render();
    });

    const addBtn = doc.createElement("button");
    addBtn.type = "button";
    addBtn.className = "spiral-day-workbench-modal__btn";
    addBtn.dataset.workbenchAction = "add-subtask";
    addBtn.textContent = messages.t("kanban", "workbench.addSubtask");
    addBtn.addEventListener("click", () => {
      const seq = nextSubtaskSeq;
      nextSubtaskSeq += 1;
      subtasks = [
        ...subtasks,
        Object.freeze({
          id: `sub-${seq}`,
          title: messages.t("kanban", "workbench.newSubtaskDefault", { index: seq }),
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

      const agentSel = doc.createElement("select");
      agentSel.className = "spiral-day-workbench-modal__agent-select";
      agentSel.dataset.subtaskAgent = sub.id;
      for (const pid of providerChoices) {
        const opt = doc.createElement("option");
        opt.value = pid;
        opt.textContent = `@${pid}`;
        agentSel.append(opt);
      }
      agentSel.value = sub.provider;
      agentSel.addEventListener("change", () => {
        const current = subtasks[idx] ?? sub;
        subtasks[idx] = Object.freeze({ ...current, provider: agentSel.value as AgentProviderId });
      });

      const modelIn = doc.createElement("input");
      modelIn.type = "text";
      modelIn.className = "spiral-day-workbench-modal__model-input";
      modelIn.dataset.subtaskModel = sub.id;
      modelIn.placeholder = messages.t("kanban", "workbench.modelPlaceholder");
      modelIn.value = sub.model ?? "";
      modelIn.addEventListener("input", () => {
        const current = subtasks[idx] ?? sub;
        const mVal = modelIn.value.trim();
        const { model: _oldModel, ...rest } = current;
        subtasks[idx] = Object.freeze(mVal ? { ...rest, model: mVal } : { ...rest });
      });

      const titleIn = doc.createElement("input");
      titleIn.type = "text";
      titleIn.className = "spiral-day-workbench-modal__subtask-input";
      titleIn.value = sub.title;
      titleIn.addEventListener("input", () => {
        const current = subtasks[idx] ?? sub;
        subtasks[idx] = Object.freeze({ ...current, title: titleIn.value });
      });

      const removeBtn = doc.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "spiral-day-workbench-modal__remove-btn";
      removeBtn.textContent = "×";
      removeBtn.title = messages.t("kanban", "workbench.removeSubtask");
      removeBtn.setAttribute?.("aria-label", messages.t("kanban", "workbench.removeSubtask"));
      removeBtn.addEventListener("click", () => {
        subtasks = subtasks.filter((item) => item.id !== sub.id);
        render();
      });

      li.append(batchBadge, agentSel, modelIn, titleIn, removeBtn);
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
    dispatchBtn.className = "spiral-day-workbench-modal__btn spiral-day-workbench-modal__btn--primary mod-cta";
    dispatchBtn.dataset.workbenchAction = "dispatch-all";
    dispatchBtn.disabled = submitting;
    dispatchBtn.textContent = messages.t("kanban", "workbench.dispatchAll", {
      count: subtasks.length,
    });
    dispatchBtn.addEventListener("click", () => {
      if (submitting || destroyed || subtasks.length === 0) return;
      submitting = true;
      dispatchBtn.disabled = true;
      const submission = Object.freeze({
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
      });
      void Promise.resolve(options.onDispatchSquad(submission)).catch(() => {
        submitting = false;
        if (!destroyed) dispatchBtn.disabled = false;
      });
    });

    footer.append(cancelBtn, dispatchBtn);
    container.append(footer);
  };

  render();

  return Object.freeze({
    destroy() {
      destroyed = true;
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
      onDispatchSquad: (submission) => {
        this.close();
        void Promise.resolve(this.#options.onDispatchSquad(submission));
      },
    });
  }

  override onClose(): void {
    this.#handle?.destroy();
    this.#handle = undefined;
  }
}
