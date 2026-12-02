import { Modal, type App } from "obsidian";
import type { ArchiveInsertOrder } from "../../core/v2-types";
import { enWave2aArchive } from "../../i18n/locales/en/wave2a";
import { zhCNWave2aArchive } from "../../i18n/locales/zh-CN/wave2a";
import { createMessages, defineLocaleNamespace } from "../../i18n/resolver";
import type { MessageArguments } from "../../i18n/types";

export interface ArchiveModalConfirmPayload {
  readonly targetPath: string;
  readonly insertOrder: ArchiveInsertOrder;
}

export interface ArchiveModalMountOptions {
  readonly completedCount: number;
  readonly initialTargetPath?: string;
  readonly initialInsertOrder?: ArchiveInsertOrder;
  readonly suggestions?: readonly string[];
  readonly locale?: string;
  readonly onConfirm: (payload: ArchiveModalConfirmPayload) => void | Promise<void>;
  readonly onCancel?: () => void;
}

const wave2aArchiveNamespace = defineLocaleNamespace("wave2aArchive", enWave2aArchive, zhCNWave2aArchive);
type Wave2aArchiveCatalog = typeof enWave2aArchive;
interface Wave2aArchiveMessages {
  t<Key extends keyof Wave2aArchiveCatalog>(
    namespace: "wave2aArchive",
    key: Key,
    ...arguments_: MessageArguments<Wave2aArchiveCatalog[Key]>
  ): string;
}

function archiveMessages(locale?: string): Wave2aArchiveMessages {
  return createMessages({
    locale: locale ?? "zh-CN",
    namespaces: { wave2aArchive: wave2aArchiveNamespace },
  }) as unknown as Wave2aArchiveMessages;
}

/**
 * Pure DOM surface for the Archive Target & Insert-Order modal (v1.7.1):
 * editable target note path with quick-pick suggestions, `top`/`bottom` segmented toggle,
 * archivable-count preview, `Enter` confirm and `Esc` cancel.
 */
export function mountArchiveModalContent(
  container: HTMLElement,
  options: ArchiveModalMountOptions,
): Readonly<{ destroy(): void }> {
  const doc = container.ownerDocument;
  const messages = archiveMessages(options.locale);
  let targetPath = options.initialTargetPath?.trim() ?? "";
  let insertOrder: ArchiveInsertOrder = options.initialInsertOrder ?? "top";
  let submitting = false;

  container.replaceChildren();
  container.classList.add("spiral-day-archive-modal");

  const title = doc.createElement("h2");
  title.className = "spiral-day-archive-modal__title";
  title.textContent = messages.t("wave2aArchive", "title");
  container.append(title);

  const preview = doc.createElement("div");
  preview.className = "spiral-day-archive-modal__preview";
  preview.dataset.archivePreview = "count";
  preview.textContent = messages.t("wave2aArchive", "preview", { count: options.completedCount });
  container.append(preview);

  const targetGroup = doc.createElement("div");
  targetGroup.className = "spiral-day-archive-modal__group";
  const targetLabel = doc.createElement("label");
  targetLabel.className = "spiral-day-archive-modal__label";
  targetLabel.textContent = messages.t("wave2aArchive", "targetLabel");
  const targetInput = doc.createElement("input");
  targetInput.type = "text";
  targetInput.className = "spiral-day-archive-modal__input";
  targetInput.dataset.archiveField = "target";
  targetInput.value = targetPath;
  targetInput.placeholder = messages.t("wave2aArchive", "targetPlaceholder");
  targetInput.addEventListener("input", () => {
    targetPath = targetInput.value.trim();
    syncConfirmState();
  });
  targetGroup.append(targetLabel, targetInput);

  const suggestions = [...new Set((options.suggestions ?? []).filter((path) => path.trim().length > 0))];
  if (suggestions.length > 0) {
    const suggestionLabel = doc.createElement("span");
    suggestionLabel.className = "spiral-day-archive-modal__suggestions-label";
    suggestionLabel.textContent = messages.t("wave2aArchive", "suggestionsLabel");
    const suggestionRow = doc.createElement("div");
    suggestionRow.className = "spiral-day-archive-modal__suggestions";
    for (const suggestion of suggestions.slice(0, 6)) {
      const chip = doc.createElement("button");
      chip.type = "button";
      chip.className = "spiral-day-archive-modal__suggestion";
      chip.textContent = suggestion;
      chip.addEventListener("click", () => {
        targetPath = suggestion;
        targetInput.value = suggestion;
        syncConfirmState();
      });
      suggestionRow.append(chip);
    }
    targetGroup.append(suggestionLabel, suggestionRow);
  }
  container.append(targetGroup);

  const orderGroup = doc.createElement("div");
  orderGroup.className = "spiral-day-archive-modal__group";
  const orderLabel = doc.createElement("label");
  orderLabel.className = "spiral-day-archive-modal__label";
  orderLabel.textContent = messages.t("wave2aArchive", "orderLabel");
  const orderRow = doc.createElement("div");
  orderRow.className = "spiral-day-archive-modal__segmented";
  const orderButtons: HTMLButtonElement[] = [];
  const orderDefs: readonly Readonly<{
    readonly value: ArchiveInsertOrder;
    readonly key: "orderTop" | "orderBottom";
  }>[] = Object.freeze([
    Object.freeze({ value: "top", key: "orderTop" }),
    Object.freeze({ value: "bottom", key: "orderBottom" }),
  ]);
  for (const def of orderDefs) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "spiral-day-archive-modal__seg-btn";
    btn.dataset.archiveOrder = def.value;
    btn.dataset.active = String(insertOrder === def.value);
    btn.textContent = messages.t("wave2aArchive", def.key);
    btn.addEventListener("click", () => {
      insertOrder = def.value;
      for (const button of orderButtons) {
        button.dataset.active = String(button.dataset.archiveOrder === insertOrder);
      }
    });
    orderButtons.push(btn);
    orderRow.append(btn);
  }
  orderGroup.append(orderLabel, orderRow);
  container.append(orderGroup);

  const footer = doc.createElement("div");
  footer.className = "spiral-day-archive-modal__footer";
  const cancelBtn = doc.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "spiral-day-archive-modal__btn";
  cancelBtn.dataset.archiveAction = "cancel";
  cancelBtn.textContent = messages.t("wave2aArchive", "cancel");
  const cancel = (): void => options.onCancel?.();
  cancelBtn.addEventListener("click", cancel);

  const confirmBtn = doc.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "spiral-day-archive-modal__btn spiral-day-archive-modal__btn--primary mod-cta";
  confirmBtn.dataset.archiveAction = "confirm";
  confirmBtn.textContent = messages.t("wave2aArchive", "confirm");
  confirmBtn.title = messages.t("wave2aArchive", "emptyTarget");

  const syncConfirmState = (): void => {
    confirmBtn.disabled = targetPath.trim().length === 0;
  };
  const submit = (): void => {
    if (submitting || targetPath.trim().length === 0) return;
    submitting = true;
    confirmBtn.disabled = true;
    const payload: ArchiveModalConfirmPayload = Object.freeze({
      targetPath: targetPath.trim(),
      insertOrder,
    });
    void Promise.resolve(options.onConfirm(payload)).catch(() => {
      submitting = false;
      syncConfirmState();
    });
  };
  confirmBtn.addEventListener("click", submit);
  footer.append(cancelBtn, confirmBtn);
  container.append(footer);
  syncConfirmState();

  /** Controls that keep their native Enter behavior (Cancel must cancel). */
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
    const withModifier = keyboard.metaKey === true || keyboard.ctrlKey === true;
    // Plain Enter on a focused control (Cancel, order toggle, suggestion chip, select) must
    // activate that control instead of archiving; Cmd/Ctrl+Enter always confirms.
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
      container.classList.remove("spiral-day-archive-modal");
    },
  });
}

export class ArchiveModal extends Modal {
  readonly #options: ArchiveModalMountOptions;
  #handle: Readonly<{ destroy(): void }> | undefined;

  constructor(app: App, options: ArchiveModalMountOptions) {
    super(app);
    this.#options = options;
  }

  override onOpen(): void {
    this.#handle = mountArchiveModalContent(this.contentEl, {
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
