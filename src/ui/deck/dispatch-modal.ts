import { Modal, type App } from "obsidian";
import { isPlausibleWorkspaceDirPath } from "../../agent-deck/collectors/providers/provider-helpers";
import type { ComposedDispatchContext } from "../../agent-deck/dispatch/context-composer";
import type {
  AgentProviderId,
  DispatchDestination,
  EffortLevel,
  PermissionMode,
} from "../../core/v2-types";
import { kanbanNamespace, type KanbanMessages } from "../../editor/fractal-kanban";
import { createMessages } from "../../i18n/resolver";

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
}

export interface DispatchModalMountOptions {
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly context: ComposedDispatchContext;
  readonly initialPrompt: string;
  readonly draftPath?: string;
  readonly recentFolders?: readonly string[];
  readonly initialDestination?: DispatchDestination;
  readonly initialPermissionMode?: PermissionMode;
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

/**
 * Pure DOM surface for the Dispatch Confirmation Modal (`M01`):
 * - Header: `发给 <Agent> · 后台新会话`
 * - Destination selector (`background` / `desktop-handoff` / `terminal`)
 * - 4-segment work-mode bar (`Plan | Auto | Accept edits | Manual`)
 * - Project folder picker + editable path input
 * - Draft file banner (`发送时以草稿文件为准`) + Privacy skip banner
 * - Editable prompt preview + Source footer + `[取消]` & `[✈ 发送]`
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

  const safeRecentFolders = (options.recentFolders ?? []).filter((folder) =>
    isPlausibleWorkspaceDirPath(folder),
  );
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

  container.replaceChildren();
  container.classList.add("spiral-day-dispatch-modal");

  const header = doc.createElement("h2");
  header.className = "spiral-day-dispatch-modal__title";
  header.textContent = messages.t("kanban", "dispatch.title", { provider: options.provider });
  container.append(header);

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
  container.append(destGroup);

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
  container.append(modeGroup);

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
  container.append(folderGroup);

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

  // Editable prompt preview
  const previewGroup = doc.createElement("div");
  previewGroup.className = "spiral-day-dispatch-modal__group";
  const previewLabel = doc.createElement("label");
  previewLabel.className = "spiral-day-dispatch-modal__label";
  previewLabel.textContent = messages.t("kanban", "dispatch.previewLabel");
  const textarea = doc.createElement("textarea");
  textarea.className = "spiral-day-dispatch-modal__textarea";
  textarea.value = promptText;
  textarea.addEventListener("input", () => {
    promptText = textarea.value;
  });
  previewGroup.append(previewLabel, textarea);
  container.append(previewGroup);

  // Footer
  const footer = doc.createElement("div");
  footer.className = "spiral-day-dispatch-modal__footer";
  const sourceInfo = doc.createElement("span");
  sourceInfo.className = "spiral-day-dispatch-modal__source";
  sourceInfo.textContent = messages.t("kanban", "dispatch.sourceFooter", {
    path: options.context.sourcePath,
    line: options.context.taskLineNumber + 1,
  });

  const actions = doc.createElement("div");
  actions.className = "spiral-day-dispatch-modal__actions";

  const cancelBtn = doc.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "spiral-day-dispatch-modal__btn";
  cancelBtn.dataset.modalAction = "cancel";
  cancelBtn.textContent = messages.t("kanban", "dispatch.cancel");
  cancelBtn.addEventListener("click", () => options.onCancel?.());

  const sendBtn = doc.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "spiral-day-dispatch-modal__btn spiral-day-dispatch-modal__btn--primary";
  sendBtn.dataset.modalAction = "send";
  sendBtn.textContent = messages.t("kanban", "dispatch.send");
  sendBtn.addEventListener("click", () => {
    if (submitting) return;
    submitting = true;
    sendBtn.disabled = true;
    const payload = Object.freeze({
      provider: options.provider,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      destination,
      permissionMode,
      ...(cwd ? { cwd } : {}),
      prompt: promptText,
      promptModified: promptText !== options.initialPrompt,
      ...(options.draftPath ? { draftPath: options.draftPath } : {}),
    });
    void Promise.resolve(options.onConfirm(payload)).catch(() => {
      submitting = false;
      sendBtn.disabled = false;
    });
  });

  actions.append(cancelBtn, sendBtn);
  footer.append(sourceInfo, actions);
  container.append(footer);

  return Object.freeze({
    destroy() {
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
