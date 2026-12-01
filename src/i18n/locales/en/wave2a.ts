import type { MessageFunction } from "../../types";

/**
 * Shared Wave 2A catalogs (inline CM6 widgets, Dispatch modal, Archive modal).
 * Wave 3 consolidates these out of UI components so every string has an exact
 * `en` / `zh-CN` counterpart with matching keys and placeholders.
 */
export const enWave2aInline = Object.freeze({
  "statusMenuLabel": "Choose a task status",
  "stateMenuHint": "↑↓ to choose · Enter to confirm · Esc to cancel",
  "dropMerge": "Release to merge into this task",
  "dropNest": "Alt: nest as a subtask",
  "resendTitle": "Re-send to an agent (completed task)",
  "dragGripTitle": "Drag to an agent card to delegate",
  "stepCounter": (({ done, total }: { readonly done: number; readonly total: number }) =>
    `${done}/${total} steps`) as MessageFunction<{ done: number; total: number }>,
  "budgetCounter": (({ elapsed, estimate }: { readonly elapsed: number; readonly estimate: number }) =>
    `${elapsed}m / ${estimate}m`) as MessageFunction<{ elapsed: number; estimate: number }>,
  "budgetOverrun": (({ minutes }: { readonly minutes: number }) =>
    `over ${minutes}m`) as MessageFunction<{ minutes: number }>,
  "waitingApproval": (({ tool }: { readonly tool: string }) =>
    `Approval needed · ${tool}`) as MessageFunction<{ tool: string }>,
  "waitingApprovalGeneric": "Approval needed",
  "hitlimitStrip": "[  ◔◔   ] rate limited",
  "hitlimitBadge": "◔ HITLIMIT",
  "subagentBadgeLabel": (({ title, status }: { readonly title: string; readonly status: string }) =>
    `${title} · ${status}`) as MessageFunction<{ title: string; status: string }>,
});

export const enWave2aDispatch = Object.freeze({
  "header": (({ provider }: { readonly provider: string }) =>
    `Send to ${provider}`) as MessageFunction<{ provider: string }>,
  "sessionPlacement": "Session placement",
  "sessionNew": "New session",
  "sessionContinue": "Continue current",
  "sessionRedelegate": "Re-delegate",
  "sessionPick": "Pick a session",
  "taskCardLabel": "Task",
  "parentContextPill": (({ count }: { readonly count: number }) =>
    `Parent context attached · ${count} item(s)`) as MessageFunction<{ count: number }>,
  "promptToggleExpand": "Show prompt & context",
  "promptToggleCollapse": "Hide prompt & context",
  "optionsToggleExpand": "More options",
  "optionsToggleCollapse": "Fewer options",
  "messageFooter": (({ file }: { readonly file: string }) =>
    `As one message · ${file}`) as MessageFunction<{ file: string }>,
  "cancelHint": "Cancel (Esc)",
  "sendHint": "Send (Enter / Cmd+Enter)",
  "send": "➤ Send",
  "pickerEmpty": "—",
});

export const enWave2aArchive = Object.freeze({
  "title": "Archive completed AI tasks",
  "preview": (({ count }: { readonly count: number }) =>
    `${count} completed AI task(s) ready to archive`) as MessageFunction<{ count: number }>,
  "targetLabel": "Target archive note",
  "targetPlaceholder": "Archive/Agent Log.md",
  "suggestionsLabel": "Quick pick",
  "orderLabel": "Insert order",
  "orderTop": "Top (newest first)",
  "orderBottom": "Bottom (chronological)",
  "cancel": "Cancel (Esc)",
  "confirm": "Archive",
  "emptyTarget": "Enter a target note path",
});

export type Wave2aInlineCatalog = Readonly<{
  [Key in keyof typeof enWave2aInline]: (typeof enWave2aInline)[Key] extends (...args: infer A) => string
    ? (...args: A) => string
    : string;
}>;

export type Wave2aDispatchCatalog = Readonly<{
  [Key in keyof typeof enWave2aDispatch]: (typeof enWave2aDispatch)[Key] extends (...args: infer A) => string
    ? (...args: A) => string
    : string;
}>;

export type Wave2aArchiveCatalog = Readonly<{
  [Key in keyof typeof enWave2aArchive]: (typeof enWave2aArchive)[Key] extends (...args: infer A) => string
    ? (...args: A) => string
    : string;
}>;
