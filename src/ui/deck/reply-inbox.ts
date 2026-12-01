import type { PendingReplyItem, ReplyActionMode } from "../../agent-deck/dispatch/reply-router";
import { kanbanNamespace, type KanbanMessages } from "../../editor/fractal-kanban";
import { createMessages } from "../../i18n/resolver";
import { providerVisualMeta } from "../planner/inner-tracks";

export interface RenderReplyInboxOptions {
  readonly items: readonly PendingReplyItem[];
  readonly locale?: string;
  readonly drafts?: Map<string, string>;
  readonly onDraftChange?: (replyId: string, value: string) => void;
  readonly onJumpToSource?: (path: string, lineNumber: number) => void | Promise<void>;
  readonly onSubmitReply?: (
    item: PendingReplyItem,
    answerText: string,
    mode: ReplyActionMode,
  ) => void | Promise<void>;
}

/**
 * Pure DOM renderer for the Sidebar Reply Inbox section (`M07`), displaying all `NEEDOK?`
 * waiting-reply items with `[原文]` jump, extracted quick-choice pills (`PDF`, `HTML`, etc.),
 * custom textarea, `[先记下回答]`, and `[发回并续跑]`.
 */
export function renderReplyInboxSection(
  doc: Document,
  options: RenderReplyInboxOptions,
): HTMLElement | null {
  if (options.items.length === 0) return null;

  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;

  const section = doc.createElement("section");
  section.className = "spiral-day-reply-inbox";
  section.dataset.pendingCount = String(options.items.length);

  const header = doc.createElement("div");
  header.className = "spiral-day-reply-inbox__header";
  const title = doc.createElement("strong");
  title.className = "spiral-day-reply-inbox__title";
  title.textContent = messages.t("kanban", "reply.title", { count: options.items.length });
  header.append(title);
  section.append(header);

  const list = doc.createElement("div");
  list.className = "spiral-day-reply-inbox__list";

  for (const item of options.items) {
    const card = doc.createElement("article");
    card.className = "spiral-day-reply-inbox__card";
    card.dataset.replyId = item.id;
    card.dataset.sessionId = item.sessionId;
    card.dataset.provider = item.provider;

    const top = doc.createElement("div");
    top.className = "spiral-day-reply-inbox__card-top";
    const meta = providerVisualMeta(item.provider);
    const badge = doc.createElement("span");
    badge.className = "spiral-day-reply-inbox__provider";
    badge.textContent = `${meta.label} · ${item.title}`;
    top.append(badge);

    if (item.sourcePath && item.lineNumber !== undefined && options.onJumpToSource) {
      const jumpBtn = doc.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "spiral-day-reply-inbox__jump-btn";
      jumpBtn.dataset.replyAction = "jump-source";
      jumpBtn.textContent = messages.t("kanban", "reply.jumpSource");
      jumpBtn.addEventListener("click", () => {
        void options.onJumpToSource?.(item.sourcePath!, item.lineNumber!);
      });
      top.append(jumpBtn);
    }
    card.append(top);

    const questionEl = doc.createElement("p");
    questionEl.className = "spiral-day-reply-inbox__question";
    questionEl.textContent = `❓ ${item.question}`;
    card.append(questionEl);

    const textarea = doc.createElement("textarea");
    textarea.className = "spiral-day-reply-inbox__input";
    textarea.dataset.replyInputId = item.id;
    textarea.placeholder = messages.t("kanban", "reply.placeholder");
    textarea.value = options.drafts?.get(item.id) ?? "";

    const actions = doc.createElement("div");
    actions.className = "spiral-day-reply-inbox__actions";

    const recordBtn = doc.createElement("button");
    recordBtn.type = "button";
    recordBtn.className = "spiral-day-reply-inbox__btn";
    recordBtn.dataset.replyAction = "record-only";
    recordBtn.textContent = messages.t("kanban", "reply.recordOnly");

    const sendBtn = doc.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "spiral-day-reply-inbox__btn spiral-day-reply-inbox__btn--primary mod-cta";
    sendBtn.dataset.replyAction = "send-and-resume";
    sendBtn.textContent = messages.t("kanban", "reply.sendAndResume");

    const syncButtonsDisabled = (): void => {
      const empty = textarea.value.trim().length === 0;
      recordBtn.disabled = empty;
      sendBtn.disabled = empty;
    };

    const submit = (mode: ReplyActionMode): void => {
      const answer = textarea.value.trim();
      if (!answer) return;
      options.drafts?.delete(item.id);
      textarea.value = "";
      syncButtonsDisabled();
      void options.onSubmitReply?.(item, answer, mode);
    };

    textarea.addEventListener("input", () => {
      options.drafts?.set(item.id, textarea.value);
      options.onDraftChange?.(item.id, textarea.value);
      syncButtonsDisabled();
    });
    textarea.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        submit("send-and-resume");
      }
    });

    if (item.quickOptions.length > 0) {
      const pills = doc.createElement("div");
      pills.className = "spiral-day-reply-inbox__quick-pills";
      for (const opt of item.quickOptions) {
        const pill = doc.createElement("button");
        pill.type = "button";
        pill.className = "spiral-day-reply-inbox__quick-pill";
        pill.dataset.quickOption = opt;
        pill.textContent = opt;
        pill.addEventListener("click", () => {
          textarea.value = opt;
          options.drafts?.set(item.id, opt);
          options.onDraftChange?.(item.id, opt);
          syncButtonsDisabled();
        });
        pills.append(pill);
      }
      card.append(pills);
    }

    card.append(textarea);

    recordBtn.addEventListener("click", () => submit("record-only"));
    sendBtn.addEventListener("click", () => submit("send-and-resume"));
    syncButtonsDisabled();

    actions.append(recordBtn, sendBtn);
    card.append(actions);
    list.append(card);
  }

  section.append(list);
  return section;
}
