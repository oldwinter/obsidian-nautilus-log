import { Modal, type App } from "obsidian";
import { isPlausibleWorkspaceDirPath } from "../../agent-deck/collectors/providers/provider-helpers";
import type { ComposedDispatchContext } from "../../agent-deck/dispatch/context-composer";
import type {
  AgentProviderId,
  DispatchDestination,
  DispatchMode,
  EffortLevel,
  PermissionMode,
} from "../../core/v2-types";
import { kanbanNamespace, type KanbanMessages } from "../../editor/fractal-kanban";
import { enWave2aDispatch } from "../../i18n/locales/en/wave2a";
import { zhCNWave2aDispatch } from "../../i18n/locales/zh-CN/wave2a";
import { createMessages, defineLocaleNamespace } from "../../i18n/resolver";
import type { MessageArguments } from "../../i18n/types";

export interface DispatchModalConfirmPayload {
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly destination: DispatchDestination;
  readonly permissionMode: PermissionMode;
  readonly cwd?: string;
  readonly prompt: string;
  readonly promptModified: boolean;
  readonly draftPath?: string;
  readonly dispatchMode?: DispatchMode;
  readonly resumeSessionId?: string;
  /** Provider that owns `resumeSessionId`, when known, so dispatch fails closed on a mismatch. */
  readonly resumeSessionProvider?: AgentProviderId;
}

export interface DispatchModalMountOptions {
  readonly provider: AgentProviderId;
  readonly availableProviders?: readonly AgentProviderId[];
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly context: ComposedDispatchContext;
  readonly initialPrompt: string;
  readonly draftPath?: string;
  readonly recentFolders?: readonly string[];
  readonly initialDestination?: DispatchDestination;
  readonly initialPermissionMode?: PermissionMode;
  readonly initialDispatchMode?: DispatchMode;
  readonly initialResumeSessionId?: string;
  readonly sessions?: readonly DispatchModalSessionOption[];
  readonly locale?: string;
  readonly onConfirm: (payload: DispatchModalConfirmPayload) => void | Promise<void>;
  readonly onCancel?: () => void;
}

const DESTINATIONS: readonly Readonly<{
  readonly value: DispatchDestination;
  readonly key: "dispatch.destBackground" | "dispatch.destDesktop" | "dispatch.destTerminal";
}>[] = Object.freeze([
  Object.freeze({ value: "background", key: "dispatch.destBackground" }),
  Object.freeze({ value: "desktop-handoff", key: "dispatch.destDesktop" }),
  Object.freeze({ value: "terminal", key: "dispatch.destTerminal" }),
]);

const MODES: readonly Readonly<{
  readonly value: PermissionMode;
  readonly key: "dispatch.modePlan" | "dispatch.modeAuto" | "dispatch.modeAcceptEdits" | "dispatch.modeManual";
}>[] = Object.freeze([
  Object.freeze({ value: "plan", key: "dispatch.modePlan" }),
  Object.freeze({ value: "auto", key: "dispatch.modeAuto" }),
  Object.freeze({ value: "accept-edits", key: "dispatch.modeAcceptEdits" }),
  Object.freeze({ value: "manual", key: "dispatch.modeManual" }),
]);

const wave2aDispatchNamespace = defineLocaleNamespace("wave2aDispatch", enWave2aDispatch, zhCNWave2aDispatch);
type Wave2aDispatchCatalog = typeof enWave2aDispatch;
interface Wave2aDispatchMessages {
  t<Key extends keyof Wave2aDispatchCatalog>(
    namespace: "wave2aDispatch",
    key: Key,
    ...arguments_: MessageArguments<Wave2aDispatchCatalog[Key]>
  ): string;
}

function dispatchWave2aMessages(locale?: string): Wave2aDispatchMessages {
  return createMessages({
    locale: locale ?? "zh-CN",
    namespaces: { wave2aDispatch: wave2aDispatchNamespace },
  }) as unknown as Wave2aDispatchMessages;
}

export interface DispatchModalSessionOption {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly status?: string;
  readonly linked?: boolean;
  readonly lastActiveAtEpochMs?: number;
}

/**
 * Pure DOM surface for the `f_003` Dispatch Confirmation Modal:
 * - Agent brand dot + `发给 <Agent>` header with provider switcher pills
 * - Session placement (`new` / `continue` / `redelegate` / pick an existing session)
 * - Task preview card + optional subtask parent-context pill
 * - Collapsed-by-default prompt drawer, collapsed options drawer (destination, work mode, folder)
 * - `作为一条消息 · <file>` footer, `Esc` cancel, `Enter`/`Cmd+Enter` send
 */
export function mountDispatchModalContent(
  container: HTMLElement,
  options: DispatchModalMountOptions,
): Readonly<{ destroy(): void }> {
  const doc = container.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;
  const wave2a = dispatchWave2aMessages(options.locale);

  const safeRecentFolders = (options.recentFolders ?? []).filter((folder) =>
    isPlausibleWorkspaceDirPath(folder),
  );
  const allSessions = [...(options.sessions ?? [])];
  let selectedProvider: AgentProviderId = options.provider;
  let selectedModel = options.model ?? "";
  let destination: DispatchDestination = options.initialDestination ?? "background";
  let permissionMode: PermissionMode = options.initialPermissionMode ?? "plan";
  let cwd =
    (isPlausibleWorkspaceDirPath(options.context.resolvedCwd)
      ? options.context.resolvedCwd
      : undefined)
    ?? safeRecentFolders[0]
    ?? "";
  let promptText = options.initialPrompt;
  let submitting = false;

  // Never list foreign-provider sessions as resume candidates: resuming a session through the
  // wrong provider builds a bad CLI argv and writes a corrupt journal link.
  const providerSessions = (): DispatchModalSessionOption[] =>
    allSessions
      .filter((session) => session.provider === selectedProvider)
      .sort((left, right) => {
        const linkedDiff = Number(right.linked === true) - Number(left.linked === true);
        if (linkedDiff !== 0) return linkedDiff;
        return (right.lastActiveAtEpochMs ?? 0) - (left.lastActiveAtEpochMs ?? 0);
      });

  let sessionCandidates = providerSessions();
  const requestedMode: "new" | "continue" | "redelegate" | "pick" =
    options.initialDispatchMode ?? (sessionCandidates.length > 0 ? "continue" : "new");
  const initialMode: "new" | "continue" | "redelegate" | "pick" =
    requestedMode === "continue" && sessionCandidates.length === 0 ? "new" : requestedMode;
  let sessionMode: "new" | "continue" | "redelegate" | "pick" = initialMode;
  let resumeSessionId: string | undefined;

  /** Keeps `resumeSessionId` inside the current provider's candidate list (or clears it). */
  const reconcileResumeSelection = (): void => {
    if (sessionCandidates.length === 0) {
      if (sessionMode === "continue" || sessionMode === "pick") sessionMode = "new";
      resumeSessionId = undefined;
      return;
    }
    if (!resumeSessionId || !sessionCandidates.some((session) => session.sessionId === resumeSessionId)) {
      resumeSessionId = sessionCandidates[0]?.sessionId;
    }
  };
  resumeSessionId = options.initialResumeSessionId;
  reconcileResumeSelection();

  container.replaceChildren();
  container.classList.add("spiral-day-dispatch-modal");

  // Header: brand dot + `发给 <Agent>` + provider pills
  const header = doc.createElement("div");
  header.className = "spiral-day-dispatch-modal__header";
  const brandDot = doc.createElement("span");
  brandDot.className = "spiral-day-dispatch-modal__agent-dot";
  brandDot.dataset.provider = selectedProvider;
  brandDot.setAttribute?.("aria-hidden", "true");
  const titleEl = doc.createElement("h2");
  titleEl.className = "spiral-day-dispatch-modal__title";
  titleEl.textContent = wave2a.t("wave2aDispatch", "header", { provider: selectedProvider });
  const headerText = doc.createElement("div");
  headerText.className = "spiral-day-dispatch-modal__header-text";
  headerText.append(titleEl);
  header.append(brandDot, headerText);

  const providerChoices: AgentProviderId[] = [
    ...new Set<AgentProviderId>([
      selectedProvider,
      ...(options.availableProviders ?? []),
      "claude",
      "codex",
      "antigravity",
      "gemini-cli",
      "deepseek-harness",
    ]),
  ];
  const providerPills = doc.createElement("div");
  providerPills.className = "spiral-day-dispatch-modal__provider-pills";
  const providerPillButtons: HTMLButtonElement[] = [];
  const syncHeader = (): void => {
    titleEl.textContent = wave2a.t("wave2aDispatch", "header", { provider: selectedProvider });
    brandDot.dataset.provider = selectedProvider;
    for (const pill of providerPillButtons) {
      pill.dataset.active = String(pill.dataset.providerPill === selectedProvider);
    }
  };
  for (const pid of providerChoices) {
    const pill = doc.createElement("button");
    pill.type = "button";
    pill.className = "spiral-day-dispatch-modal__provider-pill";
    pill.dataset.providerPill = pid;
    pill.dataset.active = String(pid === selectedProvider);
    pill.textContent = `@${pid}`;
    pill.addEventListener("click", () => {
      selectedProvider = pid;
      sessionCandidates = providerSessions();
      reconcileResumeSelection();
      syncHeader();
      syncSessionMode();
      rebuildSessionPicker();
    });
    providerPillButtons.push(pill);
    providerPills.append(pill);
  }
  headerText.append(providerPills);
  container.append(header);

  // Session placement
  const sessionGroup = doc.createElement("div");
  sessionGroup.className = "spiral-day-dispatch-modal__group";
  const sessionLabel = doc.createElement("label");
  sessionLabel.className = "spiral-day-dispatch-modal__label";
  sessionLabel.textContent = wave2a.t("wave2aDispatch", "sessionPlacement");
  const sessionRow = doc.createElement("div");
  sessionRow.className = "spiral-day-dispatch-modal__segmented";
  const sessionButtons: HTMLButtonElement[] = [];
  const SESSION_MODES: readonly Readonly<{
    readonly value: "new" | "continue" | "redelegate" | "pick";
    readonly key: "sessionNew" | "sessionContinue" | "sessionRedelegate" | "sessionPick";
  }>[] = Object.freeze([
    Object.freeze({ value: "new", key: "sessionNew" }),
    Object.freeze({ value: "continue", key: "sessionContinue" }),
    Object.freeze({ value: "redelegate", key: "sessionRedelegate" }),
    Object.freeze({ value: "pick", key: "sessionPick" }),
  ]);
  const pickerSelect = doc.createElement("select");
  pickerSelect.className = "spiral-day-dispatch-modal__select spiral-day-dispatch-modal__session-picker";
  pickerSelect.dataset.dispatchField = "resume-session";
  pickerSelect.addEventListener("change", () => {
    resumeSessionId = pickerSelect.value || undefined;
    sessionMode = "pick";
    syncSessionMode();
  });
  const rebuildSessionPicker = (): void => {
    pickerSelect.replaceChildren();
    for (const session of sessionCandidates) {
      const opt = doc.createElement("option");
      opt.value = session.sessionId;
      opt.textContent = `${session.linked ? "🔗 " : ""}${session.title} · ${session.sessionId.slice(-6)}`;
      pickerSelect.append(opt);
    }
    if (sessionCandidates.length === 0) {
      const opt = doc.createElement("option");
      opt.value = "";
      opt.textContent = wave2a.t("wave2aDispatch", "pickerEmpty");
      pickerSelect.append(opt);
    }
    if (resumeSessionId && sessionCandidates.some((session) => session.sessionId === resumeSessionId)) {
      pickerSelect.value = resumeSessionId;
    } else {
      pickerSelect.value = sessionCandidates[0]?.sessionId ?? "";
    }
  };
  const syncSessionMode = (): void => {
    reconcileResumeSelection();
    for (const button of sessionButtons) {
      button.dataset.active = String(button.dataset.sessionMode === sessionMode);
    }
    pickerSelect.dataset.visible = String(sessionMode === "pick");
    const continueButton = sessionButtons.find((button) => button.dataset.sessionMode === "continue");
    if (continueButton) continueButton.disabled = sessionCandidates.length === 0;
  };
  for (const def of SESSION_MODES) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "spiral-day-dispatch-modal__seg-btn";
    btn.dataset.sessionMode = def.value;
    btn.dataset.active = String(sessionMode === def.value);
    btn.textContent = wave2a.t("wave2aDispatch", def.key);
    btn.addEventListener("click", () => {
      sessionMode = def.value;
      if (sessionMode === "continue" && !resumeSessionId) {
        resumeSessionId = sessionCandidates[0]?.sessionId;
      }
      syncSessionMode();
    });
    sessionButtons.push(btn);
    sessionRow.append(btn);
  }
  sessionGroup.append(sessionLabel, sessionRow, pickerSelect);
  container.append(sessionGroup);
  rebuildSessionPicker();
  syncSessionMode();

  // Task preview card + parent-context pill
  const taskCard = doc.createElement("div");
  taskCard.className = "spiral-day-dispatch-modal__task-card";
  const taskCardLabel = doc.createElement("span");
  taskCardLabel.className = "spiral-day-dispatch-modal__task-card-label";
  taskCardLabel.textContent = wave2a.t("wave2aDispatch", "taskCardLabel");
  const taskCardTitle = doc.createElement("strong");
  taskCardTitle.className = "spiral-day-dispatch-modal__task-card-title";
  taskCardTitle.textContent = options.context.taskTitle;
  taskCard.append(taskCardLabel, taskCardTitle);
  const parentBlockCount = options.context.parentContextBlocks?.length ?? 0;
  if (parentBlockCount > 0) {
    const parentPill = doc.createElement("span");
    parentPill.className = "spiral-day-dispatch-modal__parent-pill";
    parentPill.dataset.parentContextCount = String(parentBlockCount);
    parentPill.textContent = wave2a.t("wave2aDispatch", "parentContextPill", { count: parentBlockCount });
    taskCard.append(parentPill);
  }
  container.append(taskCard);

  // Collapsible prompt drawer (collapsed by default so everyday dispatch stays calm)
  const promptHeader = doc.createElement("button");
  promptHeader.type = "button";
  promptHeader.className = "spiral-day-dispatch-modal__drawer-toggle";
  promptHeader.dataset.dispatchAction = "toggle-prompt";
  promptHeader.dataset.expanded = "false";
  promptHeader.textContent = wave2a.t("wave2aDispatch", "promptToggleExpand");
  const promptDrawer = doc.createElement("div");
  promptDrawer.className = "spiral-day-dispatch-modal__prompt-drawer";
  promptDrawer.dataset.expanded = "false";
  promptHeader.addEventListener("click", () => {
    const next = promptDrawer.dataset.expanded !== "true";
    promptDrawer.dataset.expanded = String(next);
    promptHeader.dataset.expanded = String(next);
    promptHeader.textContent = next
      ? wave2a.t("wave2aDispatch", "promptToggleCollapse")
      : wave2a.t("wave2aDispatch", "promptToggleExpand");
  });
  container.append(promptHeader);

  // Editable prompt preview
  const previewGroup = doc.createElement("div");
  previewGroup.className = "spiral-day-dispatch-modal__group";
  const previewHeader = doc.createElement("div");
  previewHeader.className = "spiral-day-dispatch-modal__preview-head";
  const previewLabel = doc.createElement("label");
  previewLabel.className = "spiral-day-dispatch-modal__label";
  previewLabel.textContent = messages.t("kanban", "dispatch.previewLabel");
  previewHeader.append(previewLabel);

  const badgeStrip = doc.createElement("div");
  badgeStrip.className = "spiral-day-dispatch-modal__context-badges";
  const skillsCount = options.context.mountedSkills?.length ?? 0;
  if (skillsCount > 0) {
    const skillChip = doc.createElement("span");
    skillChip.className = "spiral-day-dispatch-modal__ctx-chip";
    skillChip.textContent = messages.t("kanban", "dispatch.skillsMounted", { count: skillsCount });
    badgeStrip.append(skillChip);
  }
  if (options.context.skippedPrivateCount > 0) {
    const privChip = doc.createElement("span");
    privChip.className = "spiral-day-dispatch-modal__ctx-chip spiral-day-dispatch-modal__ctx-chip--privacy";
    privChip.textContent = messages.t("kanban", "dispatch.privateExcluded", {
      count: options.context.skippedPrivateCount,
    });
    badgeStrip.append(privChip);
  }
  if (badgeStrip.children.length > 0) previewHeader.append(badgeStrip);

  const textarea = doc.createElement("textarea");
  textarea.className = "spiral-day-dispatch-modal__textarea";
  textarea.value = promptText;
  textarea.addEventListener("input", () => {
    promptText = textarea.value;
  });
  previewGroup.append(previewHeader, textarea);
  promptDrawer.append(previewGroup);
  container.append(promptDrawer);

  // Collapsible options drawer (provider select/model/destination/work mode/folder)
  const optionsToggle = doc.createElement("button");
  optionsToggle.type = "button";
  optionsToggle.className = "spiral-day-dispatch-modal__drawer-toggle";
  optionsToggle.dataset.dispatchAction = "toggle-options";
  optionsToggle.dataset.expanded = "false";
  optionsToggle.textContent = wave2a.t("wave2aDispatch", "optionsToggleExpand");
  const optionsDrawer = doc.createElement("div");
  optionsDrawer.className = "spiral-day-dispatch-modal__options-drawer";
  optionsDrawer.dataset.expanded = "false";
  optionsToggle.addEventListener("click", () => {
    const next = optionsDrawer.dataset.expanded !== "true";
    optionsDrawer.dataset.expanded = String(next);
    optionsToggle.dataset.expanded = String(next);
    optionsToggle.textContent = next
      ? wave2a.t("wave2aDispatch", "optionsToggleCollapse")
      : wave2a.t("wave2aDispatch", "optionsToggleExpand");
  });
  container.append(optionsToggle, optionsDrawer);

  // Target Agent + Model selector row (kept for API/back-compat; tucked into options)
  const agentRow = doc.createElement("div");
  agentRow.className = "spiral-day-dispatch-modal__agent-row";

  const provGroup = doc.createElement("div");
  provGroup.className = "spiral-day-dispatch-modal__group";
  const provLabel = doc.createElement("label");
  provLabel.className = "spiral-day-dispatch-modal__label";
  provLabel.textContent = messages.t("kanban", "dispatch.providerLabel");
  const provSelect = doc.createElement("select");
  provSelect.className = "spiral-day-dispatch-modal__select";
  provSelect.dataset.dispatchField = "provider";
  for (const pid of providerChoices) {
    const opt = doc.createElement("option");
    opt.value = pid;
    opt.textContent = `@${pid}`;
    provSelect.append(opt);
  }
  provSelect.value = selectedProvider;
  provSelect.addEventListener("change", () => {
    selectedProvider = provSelect.value as AgentProviderId;
    sessionCandidates = providerSessions();
    reconcileResumeSelection();
    syncHeader();
    syncSessionMode();
    rebuildSessionPicker();
  });
  provGroup.append(provLabel, provSelect);

  const modelGroup = doc.createElement("div");
  modelGroup.className = "spiral-day-dispatch-modal__group";
  const modelLabel = doc.createElement("label");
  modelLabel.className = "spiral-day-dispatch-modal__label";
  modelLabel.textContent = messages.t("kanban", "dispatch.modelLabel");
  const modelInput = doc.createElement("input");
  modelInput.type = "text";
  modelInput.className = "spiral-day-dispatch-modal__input";
  modelInput.dataset.dispatchField = "model";
  modelInput.value = selectedModel;
  modelInput.placeholder = messages.t("kanban", "dispatch.modelPlaceholder");
  modelInput.addEventListener("input", () => {
    selectedModel = modelInput.value.trim();
  });
  modelGroup.append(modelLabel, modelInput);

  agentRow.append(provGroup, modelGroup);
  optionsDrawer.append(agentRow);

  // Destination selector
  const destGroup = doc.createElement("div");
  destGroup.className = "spiral-day-dispatch-modal__group";
  const destLabel = doc.createElement("label");
  destLabel.className = "spiral-day-dispatch-modal__label";
  destLabel.textContent = messages.t("kanban", "dispatch.destinationLabel");
  const destRow = doc.createElement("div");
  destRow.className = "spiral-day-dispatch-modal__segmented";
  const destButtons: HTMLButtonElement[] = [];
  for (const def of DESTINATIONS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "spiral-day-dispatch-modal__seg-btn";
    btn.dataset.destination = def.value;
    btn.dataset.active = String(destination === def.value);
    btn.textContent = messages.t("kanban", def.key);
    btn.addEventListener("click", () => {
      destination = def.value;
      for (const b of destButtons) b.dataset.active = String(b.dataset.destination === destination);
    });
    destButtons.push(btn);
    destRow.append(btn);
  }
  destGroup.append(destLabel, destRow);
  optionsDrawer.append(destGroup);

  // 4-segment work-mode bar
  const modeGroup = doc.createElement("div");
  modeGroup.className = "spiral-day-dispatch-modal__group";
  const modeLabel = doc.createElement("label");
  modeLabel.className = "spiral-day-dispatch-modal__label";
  modeLabel.textContent = messages.t("kanban", "dispatch.modeLabel");
  const modeRow = doc.createElement("div");
  modeRow.className = "spiral-day-dispatch-modal__segmented";
  const modeButtons: HTMLButtonElement[] = [];
  for (const def of MODES) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "spiral-day-dispatch-modal__seg-btn";
    btn.dataset.permissionMode = def.value;
    btn.dataset.active = String(permissionMode === def.value);
    btn.textContent = messages.t("kanban", def.key);
    btn.addEventListener("click", () => {
      permissionMode = def.value;
      for (const b of modeButtons) b.dataset.active = String(b.dataset.permissionMode === permissionMode);
    });
    modeButtons.push(btn);
    modeRow.append(btn);
  }
  modeGroup.append(modeLabel, modeRow);
  optionsDrawer.append(modeGroup);

  // Project folder picker + input
  const folderGroup = doc.createElement("div");
  folderGroup.className = "spiral-day-dispatch-modal__group";
  const folderLabel = doc.createElement("label");
  folderLabel.className = "spiral-day-dispatch-modal__label";
  folderLabel.textContent = messages.t("kanban", "dispatch.folderLabel");
  const folderInput = doc.createElement("input");
  folderInput.type = "text";
  folderInput.className = "spiral-day-dispatch-modal__input";
  folderInput.value = cwd;
  folderInput.placeholder = messages.t("kanban", "dispatch.folderPlaceholder");
  folderInput.addEventListener("input", () => {
    cwd = folderInput.value.trim();
  });
  folderGroup.append(folderLabel, folderInput);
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
        folderInput.value = recent;
      });
      chips.append(chip);
    }
    folderGroup.append(chips);
  }
  optionsDrawer.append(folderGroup);

  // Draft file banner
  if (options.draftPath) {
    const draftBanner = doc.createElement("div");
    draftBanner.className = "spiral-day-dispatch-modal__banner";
    draftBanner.dataset.bannerKind = "draft";
    draftBanner.textContent = messages.t("kanban", "dispatch.draftBanner", {
      path: options.draftPath,
    });
    container.append(draftBanner);
  }

  // Privacy filter skip notice
  if (options.context.skippedPrivateCount > 0) {
    const privBanner = doc.createElement("div");
    privBanner.className = "spiral-day-dispatch-modal__banner spiral-day-dispatch-modal__banner--privacy";
    privBanner.dataset.bannerKind = "privacy";
    privBanner.textContent = messages.t("kanban", "dispatch.privacySkipped", {
      count: options.context.skippedPrivateCount,
    });
    container.append(privBanner);
  }

  // Footer
  const footer = doc.createElement("div");
  footer.className = "spiral-day-dispatch-modal__footer";
  const sourceInfo = doc.createElement("span");
  sourceInfo.className = "spiral-day-dispatch-modal__source";
  const messageFile = options.draftPath ?? options.context.sourcePath;
  sourceInfo.textContent = wave2a.t("wave2aDispatch", "messageFooter", { file: messageFile });
  sourceInfo.title = messageFile;

  const actions = doc.createElement("div");
  actions.className = "spiral-day-dispatch-modal__actions";

  const cancelBtn = doc.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "spiral-day-dispatch-modal__btn";
  cancelBtn.dataset.modalAction = "cancel";
  cancelBtn.textContent = wave2a.t("wave2aDispatch", "cancelHint");
  const cancel = (): void => options.onCancel?.();
  cancelBtn.addEventListener("click", cancel);

  const sendBtn = doc.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "spiral-day-dispatch-modal__btn spiral-day-dispatch-modal__btn--primary mod-cta";
  sendBtn.dataset.modalAction = "send";
  sendBtn.textContent = `${wave2a.t("wave2aDispatch", "send")} (Enter / Cmd+Enter)`;
  sendBtn.title = wave2a.t("wave2aDispatch", "sendHint");
  const submit = (): void => {
    if (submitting) return;
    submitting = true;
    sendBtn.disabled = true;
    const requestedEffective: "new" | "continue" | "redelegate" =
      sessionMode === "pick" ? "continue" : sessionMode;
    const chosenSession = resumeSessionId
      ? allSessions.find((session) => session.sessionId === resumeSessionId)
      : undefined;
    // A chosen resume session's provider always wins so provider + resume id can never diverge.
    const effectiveProvider = chosenSession?.provider ?? selectedProvider;
    const effectiveMode: "new" | "continue" | "redelegate" =
      requestedEffective === "continue" && !resumeSessionId ? "new" : requestedEffective;
    const effectiveResume =
      effectiveMode === "continue" && resumeSessionId ? resumeSessionId : undefined;
    const payload: DispatchModalConfirmPayload = Object.freeze({
      provider: effectiveProvider,
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      destination,
      permissionMode,
      ...(cwd ? { cwd } : {}),
      prompt: promptText,
      promptModified: promptText !== options.initialPrompt,
      ...(options.draftPath ? { draftPath: options.draftPath } : {}),
      dispatchMode: effectiveMode,
      ...(effectiveResume ? { resumeSessionId: effectiveResume } : {}),
      ...(effectiveResume && chosenSession ? { resumeSessionProvider: chosenSession.provider } : {}),
    });
    void Promise.resolve(options.onConfirm(payload)).catch(() => {
      submitting = false;
      sendBtn.disabled = false;
    });
  };
  sendBtn.addEventListener("click", submit);

  actions.append(cancelBtn, sendBtn);
  footer.append(sourceInfo, actions);
  container.append(footer);

  /** Controls that keep their native Enter behavior (Cancel must cancel, `<select>` must open). */
  const isInteractiveEnterTarget = (target: unknown): boolean => {
    const elementLike = target as {
      tagName?: string;
      closest?: (selector: string) => unknown;
      getAttribute?: (name: string) => string | null;
    } | null;
    if (!elementLike) return false;
    const tag = elementLike.tagName?.toUpperCase?.() ?? "";
    if (tag === "BUTTON" || tag === "SELECT" || tag === "A" || tag === "TEXTAREA") return true;
    const role = elementLike.getAttribute?.("role") ?? "";
    if (role === "button" || role === "menuitem" || role === "option") return true;
    if (typeof elementLike.closest === "function") {
      try {
        if (elementLike.closest("button,select,a,textarea,[role=\"button\"],[role=\"menuitem\"]")) return true;
      } catch {
        // Detached/fake DOM without selector support: fall through to the tag check.
      }
    }
    return false;
  };
  const onKeyDown = (event: Event): void => {
    const keyboard = event as KeyboardEvent;
    if (keyboard.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (keyboard.key !== "Enter") return;
    const tag = (keyboard.target as { tagName?: string } | null)?.tagName?.toUpperCase?.() ?? "";
    const withModifier = keyboard.metaKey === true || keyboard.ctrlKey === true;
    if (tag === "TEXTAREA" && !withModifier) return;
    // Plain Enter belongs to the focused control: Enter on Cancel cancels, Enter on a
    // `<select>` opens it, Enter on another button activates that button.
    if (!withModifier && isInteractiveEnterTarget(keyboard.target)) return;
    event.preventDefault();
    event.stopPropagation();
    submit();
  };
  container.addEventListener("keydown", onKeyDown);

  return Object.freeze({
    destroy() {
      container.removeEventListener?.("keydown", onKeyDown);
      container.replaceChildren();
      container.classList.remove("spiral-day-dispatch-modal");
    },
  });
}

export class DispatchModal extends Modal {
  readonly #options: DispatchModalMountOptions;
  #handle: Readonly<{ destroy(): void }> | undefined;

  constructor(app: App, options: DispatchModalMountOptions) {
    super(app);
    this.#options = options;
  }

  override onOpen(): void {
    this.#handle = mountDispatchModalContent(this.contentEl, {
      ...this.#options,
      onCancel: () => {
        this.#options.onCancel?.();
        this.close();
      },
      onConfirm: (payload) => {
        this.close();
        void Promise.resolve(this.#options.onConfirm(payload));
      },
    });
  }

  override onClose(): void {
    this.#handle?.destroy();
    this.#handle = undefined;
  }
}
