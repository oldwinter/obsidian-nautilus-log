import type { MessageFunction } from "../../types";

export const enAgentDeck = Object.freeze({
  "view.title": "Agent Deck",
  "search.placeholder": "Search sessions…",
  "search.clear": "Clear search",
  "search.noMatches": "No matching sessions.",
  "action.refresh": "Refresh sessions",
  "action.workbench": "Open Workbench",
  "action.dashboard": "Open Dashboard",
  "action.settings": "Settings",
  "pill.organizeLayout": "Organize journal",
  "pill.archiveCompleted": "Archive done AI",
  "pill.jumpDoing": "Jump to Doing",
  "kpi.collabDuration": "Collab Time",
  "kpi.sevenDayDelta": (({ sign, percent }: { readonly sign: string; readonly percent: number }) =>
    `vs 7d ${sign}${percent}%`) as MessageFunction<{ sign: string; percent: number }>,
  "kpi.sevenDayBaselineNone": "Building 7d baseline",
  "kpi.tokens": "Total Tokens",
  "kpi.tokensUnavailable": "Usage unavailable",
  "kpi.sessions": "Sessions",
  "kpi.concurrencyTrack": "24h Concurrency Track",
  "kpi.hourTooltip": (({
    hour,
    active,
    concurrent,
    peak,
  }: {
    readonly hour: number;
    readonly active: number;
    readonly concurrent: number;
    readonly peak: number;
  }) => `${String(hour).padStart(2, "0")}:00 · ${active}m active · ${concurrent}m concurrent (peak ${peak})`) as MessageFunction<{
    hour: number;
    active: number;
    concurrent: number;
    peak: number;
  }>,
  "active.header": (({ running, waiting }: { readonly running: number; readonly waiting: number }) =>
    `${running} running · ${waiting} waiting on you`) as MessageFunction<{
    running: number;
    waiting: number;
  }>,
  "active.empty": "No active sessions right now.",
  "tab.byProject": "By Project",
  "tab.byStatus": "By Status",
  "tab.list": "List",
  "project.unassigned": "Unassigned Workspace",
  "project.openFolder": "Open folder",
  "project.activeCount": (({ count }: { readonly count: number }) => `${count} active`) as MessageFunction<{
    count: number;
  }>,
  "status.waiting": "Waiting Reply",
  "status.unclaimed": "Unclaimed",
  "status.running": "Running",
  "status.error": "Error",
  "status.completed": "Completed",
  "session.hostedBy": (({ container }: { readonly container: string }) => `via ${container}`) as MessageFunction<{
    container: string;
  }>,
  "session.subagents": (({ count }: { readonly count: number }) => `${count} subagent(s)`) as MessageFunction<{
    count: number;
  }>,
  "recent.title": "Recent Sessions",
  "recent.window7": "7d",
  "recent.window30": "30d",
  "recent.window120": "120d",
  "recent.stackByAgent": "By Agent",
  "recent.stackByProject": "By Project",
  "recent.empty": "No sessions in this window.",
  "matrix.title": "Agents Matrix",
  "matrix.primaryHint": "Star up to 2 primary agents for full-history scans",
  "matrix.starPrimary": "Toggle primary agent",
  "matrix.primaryReplaced": (({ removed, added }: { readonly removed: string; readonly added: string }) =>
    `Primary slot full: replaced ${removed} with ${added}.`) as MessageFunction<{
    removed: string;
    added: string;
  }>,
  "session.unboundNotice": (({ workspace }: { readonly workspace: string }) =>
    `Unbound session (${workspace}). Link it to a task to open directly in your Daily Note.`) as MessageFunction<{
    workspace: string;
  }>,
  "reply.recordedNotice": "Reply recorded in Daily Note.",
  "reply.resumedNotice": "Reply sent to Agent and resumed.",
  "matrix.notInstalled": "Not detected",
  "matrix.addCustomAcp": "+ Custom ACP",
  "matrix.acpSlugPlaceholder": "slug (e.g. kiro)",
  "matrix.acpNamePlaceholder": "Display name",
  "matrix.acpCommandPlaceholder": "CLI command or session dir",
  "matrix.acpModeCommand": "CLI Command",
  "matrix.acpModeSessionDir": "Session Directory",
  "matrix.acpCommandInputPlaceholder": "CLI command or binary path (e.g. kiro or /usr/local/bin/kiro)",
  "matrix.acpSessionDirPlaceholder": "Session directory (e.g. ~/.kiro/sessions)",
  "matrix.acpInvalidError": "Enter a valid slug, display name, and command or session directory.",
  "matrix.acpSshPlaceholder": "Optional SSH host (user@host)",
  "matrix.acpSave": "Add",
  "matrix.acpCancel": "Cancel",
  "passive.title": "Zero-Config Passive Mode",
  "passive.toggleOn": "Passive Auto-Log: ON",
  "passive.toggleOff": "Passive Auto-Log: OFF",
  "passive.step1Num": "01",
  "passive.step1Text": "Keep Obsidian open",
  "passive.step2Num": "02",
  "passive.step2Text": "Work in your CLI agents as usual",
  "passive.step3Num": "03",
  "passive.step3Text": "Review your structured Daily Note",
  "history.chartTitle": "Last 14 days",
  "history.filterAll": "All",
  "history.filterRateLimited": "Rate limited",
  "history.filterRunning": "Running",
  "history.filterWaiting": "Waiting",
  "history.title": "7-Day Spiral History",
  "history.today": "Today",
  "settings.sectionTitle": "Agent Deck & Multi-Agent Journal",
  "settings.agentDeckEnabled": "Enable Agent Deck",
  "settings.agentDeckEnabledDesc": "Passively scan local AI coding agent session stores (local-only, zero network).",
  "settings.passiveAutoLog": "Zero-config passive auto-log",
  "settings.passiveAutoLogDesc": "Automatically record detected external CLI sessions into today's Daily Note via BlockWriteQueue.",
  "settings.verbosity": "Auto-log round verbosity",
  "settings.verbosityDesc": "Choose how many unpinned rounds remain expanded inside each journal task.",
  "settings.verbosityConcise": "Concise (latest 2 + pinned)",
  "settings.verbosityStandard": "Standard (latest 4 + pinned)",
  "settings.verbosityDetailed": "Detailed (all rounds)",
  "settings.timingWriteStyle": "Timing writeback style",
  "settings.timingWriteStyleDesc": "Default writes non-destructive child `- ⏱` blocks without overwriting task estimates.",
  "settings.timingChildBlock": "Child `- ⏱` block (Recommended)",
  "settings.timingInlinePrefix": "Legacy inline `HH:MM-HH:MM` prefix",
  "settings.archiveNotePath": "Completed AI archive note",
  "settings.archiveNotePathDesc": "Vault path where archived completed AI task subtrees are appended.",
  "settings.longReplyFolder": "Long reply offload folder",
  "settings.longReplyFolderDesc": "Replies longer than the inline threshold are saved here and linked back cleanly.",
  "settings.dispatchTimeout": "ACP dispatch timeout (minutes)",
  "settings.dispatchTimeoutDesc": "Maximum runtime before a background CLI dispatch is aborted (default 15 min).",
  "settings.schedulePreset": "Spiral schedule preset",
  "settings.schedulePresetDesc": "Choose a built-in day window preset or Custom to use Chart start/end hours above.",
  "settings.scheduleEarlyBird": "Early Bird (06:00–21:00, cutoff 03:00)",
  "settings.scheduleStandard": "Standard (08:00–23:00, cutoff 04:00)",
  "settings.scheduleNightOwl": "Night Owl (10:00–02:00 next day, cutoff 05:00)",
  "settings.scheduleCustom": "Custom (uses Chart start/end hours)",
  "settings.dayCutoffHour": "Late-night day cutoff hour",
  "settings.dayCutoffHourDesc": "Hours after midnight (0–6) that still belong to yesterday's logical workday (0 = midnight).",
  "settings.archiveInsertOrder": "Archive insert order",
  "settings.archiveInsertOrderDesc": "Place archived completed AI tasks at the top (newest first) or bottom (chronological) of the archive note.",
  "settings.archiveInsertOrderTop": "Top (newest first)",
  "settings.archiveInsertOrderBottom": "Bottom (chronological)",
  "settings.notifyOnWaiting": "Notify when an agent waits for you",
  "settings.notifyOnWaitingDesc": "Send a local OS notification when a session needs approval, a reply, or hits a rate limit.",
  "settings.notifyOnReview": "Notify when an agent finishes",
  "settings.notifyOnReviewDesc": "Send a local OS notification when a session completes and is ready for review.",
  "settings.sessionLinkClickAction": "Session link click action",
  "settings.sessionLinkClickActionDesc": "Choose what clicking a session link does: focus the Agent Deck card, copy a terminal resume command, or ask each time.",
  "settings.sessionLinkDeck": "Focus Agent Deck card",
  "settings.sessionLinkTerminalResume": "Copy terminal resume command",
  "settings.sessionLinkAsk": "Ask each time",
  "settings.defaultOrganizeGroupMode": "Default journal organize mode",
  "settings.defaultOrganizeGroupModeDesc": "Grouping applied by Organize journal from the Deck and Command Palette.",
  "settings.organizeStatus": "By status",
  "settings.organizeStatusDetailed": "By detailed status",
  "settings.organizeRounds": "By conversation rounds",
  "deck.calls": (({ count }: { readonly count: number }) => `${count} calls`) as MessageFunction<{ count: number }>,
  "deck.prompts": (({ count }: { readonly count: number }) => `${count} prompts`) as MessageFunction<{ count: number }>,
  "deck.sevenDayAverage": (({ sign, percent }: { readonly sign: string; readonly percent: number }) =>
    `vs 7d avg ${sign}${percent}%`) as MessageFunction<{ sign: string; percent: number }>,
  "deck.statusRateLimited": "Rate limited",
  "deck.manage": "Manage",
  "deck.tracking": "Tracking",
  "deck.track": "Track",
  "deck.scan": "Scan",
  "deck.open": "Open",
  "deck.jumpToSession": "Jump to session",
  "deck.approvalPrefix": "Needs approval · ",
  "deck.delegateTo": (({ agent, cwd }: { readonly agent: string; readonly cwd: string }) =>
    `Delegate to ${agent} · ${cwd}`) as MessageFunction<{ agent: string; cwd: string }>,
  "deck.organizeMode": "Organize mode",
  "deck.organizeStatus": "By status",
  "deck.organizeStatusDetailed": "By detailed status",
  "deck.organizeRounds": "By conversation rounds",
  "session.openInDeck": "Open in Agent Deck",
  "session.resumeInTerminal": "Copy resume command",
  "session.resumeCommandCopied": (({ command }: { readonly command: string }) =>
    `Resume command copied · ${command}`) as MessageFunction<{ command: string }>,
  "notification.approvalTitle": (({ provider }: { readonly provider: string }) =>
    `${provider} needs approval`) as MessageFunction<{ provider: string }>,
  "notification.clickToJump": "Click to jump",
  "notification.rateLimitTitle": "Spiral Day · Rate limit reached",
  "notification.reviewTitle": "Spiral Day · Ready for review",
  "notification.waitingReplyTitle": "Spiral Day · Waiting for your reply",
  "swimlane.empty": "No agent activity yet today.",
  "swimlane.human": "Human",
  "swimlane.now": "now",
  "swimlane.title": "Swimlane Timeline",
});

export type AgentDeckCatalog = Readonly<{
  [Key in keyof typeof enAgentDeck]: (typeof enAgentDeck)[Key] extends (...args: infer A) => string
    ? (...args: A) => string
    : string;
}>;
