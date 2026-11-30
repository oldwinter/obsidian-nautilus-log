import type { MessageFunction } from "../../types";

export const enKanban = Object.freeze({
  "kanban.toggleBoard": (({ count }: { readonly count: number }) => `Board ${count}`) as MessageFunction<{
    count: number;
  }>,
  "kanban.backToOutline": "Outline",
  "kanban.laneTodo": "TODO",
  "kanban.laneDoing": "DOING",
  "kanban.laneReview": "REVIEW",
  "kanban.laneDone": "DONE",
  "kanban.groupByStatus": "By Status",
  "kanban.groupByAgent": "By Agent",
  "kanban.bulkDone": "Mark All Done",
  "kanban.squadSplit": "Squad / Split",
  "kanban.mirrorBadge": "Mirror",
  "kanban.unassignedAgent": "Unassigned",
  "kanban.quickAddPlaceholder": "Add child card…",
  "kanban.noAgentOption": "No agent",
  "kanban.quickAddButton": "+ Card",
  "records.viewOutline": "Outline ▾",
  "records.viewTable": "Table ▾",
  "records.viewCards": "Cards ▾",
  "records.viewTimeline": "Timeline ▾",
  "records.collapseCount": (({ count }: { readonly count: number }) => `Collapse ${count}`) as MessageFunction<{
    count: number;
  }>,
  "records.expandCount": (({ count }: { readonly count: number }) => `Records ${count}`) as MessageFunction<{
    count: number;
  }>,
  "records.actionPin": "Pin as key record (keep when collapsed)",
  "records.actionDelegate": "Delegate & pick model",
  "records.actionOpenSession": "Open linked session",
  "records.colIndex": "#",
  "records.colRound": "Round",
  "records.colTask": "Task",
  "records.colConclusion": "Conclusion",
  "records.colTokens": "Tokens",
  "records.colPinned": "Pinned",
  "records.colActions": "Actions",
  "records.exportedNotice": (({ format }: { readonly format: string }) =>
    `Exported task records (${format}).`) as MessageFunction<{ format: string }>,
  "inline.delegateTitle": "Dispatch to Agent (or drag onto an Agent card)",
  "inline.delegateAria": "Dispatch to Agent",
  "inline.cancel": "Cancel",
  "inline.retry": "Retry",
  "inline.runningDefault": "Running",
  "inline.stripRunning": "[  ###  ] Running",
  "inline.stripWaiting": "[  ?!   ] Waiting",
  "inline.stripReview": "[  ✓✓✓  ] Review",
  "inline.stripError": "[  xxx  ] Failed",
  "inline.jobFailed": "Dispatch failed",
  "inline.jobCancelled": "Cancelled",
  "inline.jobRunning": (({ provider }: { readonly provider: string }) =>
    `${provider} running in background`) as MessageFunction<{ provider: string }>,
  "inline.waitingConfirm": "Waiting for confirmation",
  "inline.waitingReview": "Waiting for acceptance",
  "inline.usageInput": (({ value }: { readonly value: string }) => `In ${value}`) as MessageFunction<{ value: string }>,
  "inline.usageOutput": (({ value }: { readonly value: string }) => `Out ${value}`) as MessageFunction<{ value: string }>,
  "inline.usageCache": (({ value }: { readonly value: string }) => `Cache ${value}`) as MessageFunction<{ value: string }>,
  "inline.usageTotal": (({ value }: { readonly value: string }) => `Total ${value}`) as MessageFunction<{ value: string }>,
  "inline.usageUnavailable": "Usage unavailable",
  "menu.delegateDefault": "Delegate to default Agent",
  "menu.delegateChooseModel": "Delegate & choose model…",
  "dispatch.title": (({ provider }: { readonly provider: string }) =>
    `Send to ${provider} · New Background Session`) as MessageFunction<{ provider: string }>,
  "dispatch.destinationLabel": "Where to work next",
  "dispatch.destBackground": "Background (Auto-log)",
  "dispatch.destDesktop": "Desktop Handoff",
  "dispatch.destTerminal": "Terminal",
  "dispatch.modeLabel": "Work mode",
  "dispatch.modePlan": "Plan",
  "dispatch.modeAuto": "Auto",
  "dispatch.modeAcceptEdits": "Accept edits",
  "dispatch.modeManual": "Manual",
  "dispatch.folderLabel": "Project folder",
  "dispatch.folderPlaceholder": "/path/to/workspace",
  "dispatch.draftBanner": (({ path }: { readonly path: string }) =>
    `Draft note (source of truth on send): ${path}`) as MessageFunction<{ path: string }>,
  "dispatch.privacySkipped": (({ count }: { readonly count: number }) =>
    `Privacy filter: skipped ${count} private note(s)`) as MessageFunction<{ count: number }>,
  "dispatch.previewLabel": "Editable prompt preview",
  "dispatch.sourceFooter": (({ path, line }: { readonly path: string; readonly line: number }) =>
    `Source: ${path}#L${line}`) as MessageFunction<{ path: string; line: number }>,
  "dispatch.cancel": "Cancel",
  "dispatch.send": "✈ Send",
  "workbench.title": "Multi-Agent Squad Workbench",
  "workbench.projectLabel": "Project name",
  "workbench.folderLabel": "Workspace directory",
  "workbench.targetNoteLabel": "Target note",
  "workbench.goalLabel": "Project goal",
  "workbench.goalPlaceholder": "Describe the goal to split across your squad…",
  "workbench.presetsLabel": "Squad presets",
  "workbench.stewardToggle": "Enable Steward synthesis & QA",
  "workbench.autoFollowUpToggle": "Auto follow-up rounds (max 2)",
  "workbench.copilotSplit": "✨ AI Copilot Split & Cast",
  "workbench.templateSplit": "Quick Template Split",
  "workbench.addSubtask": "+ Add Subtask",
  "workbench.newSubtaskDefault": (({ index }: { readonly index: number }) =>
    `Subtask ${index}`) as MessageFunction<{ index: number }>,
  "workbench.removeSubtask": "Remove",
  "workbench.modelPlaceholder": "Model (optional)",
  "workbench.modeLabel": "Work mode",
  "workbench.conflictWarning": (({ count }: { readonly count: number }) =>
    `⚠ ${count} file overlap conflict(s) detected in same batch`) as MessageFunction<{ count: number }>,
  "workbench.staggerAction": "Stagger into Batches",
  "workbench.dispatchAll": (({ count }: { readonly count: number }) =>
    `Write & Dispatch (${count})`) as MessageFunction<{ count: number }>,
  "reply.title": (({ count }: { readonly count: number }) =>
    `Waiting on You (${count})`) as MessageFunction<{ count: number }>,
  "reply.jumpSource": "Source",
  "reply.placeholder": "Type your reply…",
  "reply.recordOnly": "Record Answer",
  "reply.sendAndResume": "Send & Resume",
});

export type KanbanCatalog = Readonly<{
  [Key in keyof typeof enKanban]: (typeof enKanban)[Key] extends (...args: infer A) => string
    ? (...args: A) => string
    : string;
}>;
