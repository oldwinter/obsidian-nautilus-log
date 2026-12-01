import type { MessageFunction } from "../../types";

export const enInsights = Object.freeze({
  "dreaming.reviewTitle": (({ current, total }: { readonly current: number; readonly total: number }) =>
    `Memory Review ${current}/${total}`) as MessageFunction<{ current: number; total: number }>,
  "dreaming.sourceLabel": "Source",
  "dreaming.decisionLabel": "Review decision",
  "dreaming.decisionValid": "Approve (Valid)",
  "dreaming.decisionReject": "Reject (Suppress)",
  "dreaming.decisionSuperseded": "Mark Superseded",
  "dreaming.helperValid": "Approved memories become active context and write a backlink under the source task.",
  "dreaming.helperReject": "Rejected memories are suppressed by fingerprint and will not be distilled again.",
  "dreaming.helperSuperseded": "Superseded memories stay archived without being injected into new dispatches.",
  "dreaming.saveNext": "Save & Next",
  "dreaming.skip": "Skip",
  "dreaming.empty": "No pending memories waiting for review.",
  "dreaming.todayFallback": "Today",
  "dreaming.noticeEmpty": "No new memories waiting for review.",
  "dreaming.noticeCompleted": "Memory review completed and memory index updated.",
  "dreaming.healthTitle": "Memory Health Check",
  "dreaming.healthSummary": (({
    total,
    valid,
    pending,
    issues,
  }: {
    readonly total: number;
    readonly valid: number;
    readonly pending: number;
    readonly issues: number;
  }) => `${total} total · ${valid} valid · ${pending} pending · ${issues} issue(s)`) as MessageFunction<{
    total: number;
    valid: number;
    pending: number;
    issues: number;
  }>,
  "dreaming.healthAllClean": "All memories are healthy with valid sources and zero duplicates.",
  "dreaming.jumpSource": "Jump",
  "dashboard.title": "AI Collaboration Review",
  "dashboard.rangeToday": "Today",
  "dashboard.range7d": "7 Days",
  "dashboard.range30d": "30 Days",
  "dashboard.range90d": "90 Days",
  "dashboard.range365d": "Last Year",
  "dashboard.openDeck": "Session Deck",
  "dashboard.refresh": "Refresh Data",
  "dashboard.copyBrief": "Copy Brief",
  "dashboard.heatmapTitle": "Daily Token Heatmap",
  "dashboard.kpiTokens": "Total Tokens",
  "dashboard.kpiDuration": "Deduped Duration",
  "dashboard.kpiSessions": "Sessions",
  "dashboard.kpiActiveDays": "Active Days",
  "dashboard.tokensUnavailable": "Usage unavailable",
  "dashboard.rhythmTitle": "24h Rhythm & Concurrency",
  "dashboard.legendActive": "Active",
  "dashboard.legendParallel": "Parallel",
  "dashboard.rhythmMeta": (({ peakHour, parallel, peak }: {
    readonly peakHour: string;
    readonly parallel: string;
    readonly peak: number;
  }) => `Peak ${peakHour} · Parallel ${parallel} · Max ${peak}x`) as MessageFunction<{
    peakHour: string;
    parallel: string;
    peak: number;
  }>,
  "dashboard.agentsTitle": "Agent Distribution",
  "dashboard.modelsTitle": "Model Distribution",
  "dashboard.projectsTitle": "Project Effort",
  "dashboard.searchProjects": "Filter projects…",
  "dashboard.showAllProjects": (({ count }: { readonly count: number }) =>
    `Show all ${count} projects`) as MessageFunction<{ count: number }>,
  "dashboard.collapseProjects": "Show top 10",
  "dashboard.pageNotFound": (({ name }: { readonly name: string }) =>
    `No vault note found for "${name}".`) as MessageFunction<{ name: string }>,
  "dashboard.clearFilter": "Clear Filter",
  "dashboard.openPage": "Open Page",
  "dashboard.reassignProject": "Re-assign project…",
  "dashboard.sortDuration": "Duration",
  "dashboard.sortTokens": "Tokens",
  "dashboard.sortSessions": "Sessions",
  "dashboard.sortName": "Name",
  "dashboard.modelRow": (({
    model,
    tokens,
    cachePart,
    rounds,
    duration,
  }: {
    readonly model: string;
    readonly tokens: string;
    readonly cachePart: string;
    readonly rounds: number;
    readonly duration: string;
  }) => `${model} · ${tokens}${cachePart} · ${rounds} rounds · ${duration}`) as MessageFunction<{
    model: string;
    tokens: string;
    cachePart: string;
    rounds: number;
    duration: string;
  }>,
  "dashboard.cacheHitPart": (({ percent }: { readonly percent: number }) =>
    ` · Cache ${percent}%`) as MessageFunction<{ percent: number }>,
  "dashboard.noticeCopiedBrief": "Copied AI collaboration brief to clipboard.",
  "dashboard.noticeCopied30dBrief": "Copied 30-day AI collaboration brief.",
  "popover.statusBarCompact": (({
    duration,
    tokens,
    running,
    waiting,
  }: {
    readonly duration: string;
    readonly tokens: string;
    readonly running: number;
    readonly waiting: number;
  }) => `🤖 ${duration} · ${tokens} · ${running} run ${waiting} wait`) as MessageFunction<{
    duration: string;
    tokens: string;
    running: number;
    waiting: number;
  }>,
  "popover.sessionCount": (({ count }: { readonly count: number }) =>
    `${count} ${count === 1 ? "session" : "sessions"}`) as MessageFunction<{ count: number }>,
  "popover.groupUnassigned": "Unassigned",
  "popover.unboundNotice": (({ workspace }: { readonly workspace: string }) =>
    `Unbound session (${workspace}). Open Agent Deck to bind it to a Daily Note task.`) as MessageFunction<{
    workspace: string;
  }>,
  "security.auditWritten": (({
    path,
    sessions,
    calls,
  }: {
    readonly path: string;
    readonly sessions: number;
    readonly calls: number;
  }) =>
    `Security replay report written to ${path} (${sessions} sessions scanned, ${calls} tool calls replayed).`) as MessageFunction<{
    path: string;
    sessions: number;
    calls: number;
  }>,
  "security.auditFailed": (({ path }: { readonly path: string }) =>
    `Failed to write security audit report: ${path}`) as MessageFunction<{ path: string }>,
  "security.guardrailsReloaded": (({ count }: { readonly count: number }) =>
    `Reloaded ACP guardrails cache (${count} allowlist rule(s)).`) as MessageFunction<{ count: number }>,
  "security.reportTitle": "# Agent Security Audit Report",
  "security.reportOverview": "> [!info] Security Replay Overview",
  "security.reportGenerated": (({ ts }: { readonly ts: string }) =>
    `> - **Generated**: ${ts}`) as MessageFunction<{ ts: string }>,
  "security.reportWindow": (({ days }: { readonly days: number }) =>
    `> - **Window**: Last ${days} days`) as MessageFunction<{ days: number }>,
  "security.reportScanned": (({ count }: { readonly count: number }) =>
    `> - **Scanned Sessions**: ${count}`) as MessageFunction<{ count: number }>,
  "security.reportReplayed": (({ count }: { readonly count: number }) =>
    `> - **Replayed Tool Calls**: ${count}`) as MessageFunction<{ count: number }>,
  "security.reportFlagged": (({
    total,
    high,
    medium,
    low,
  }: {
    readonly total: number;
    readonly high: number;
    readonly medium: number;
    readonly low: number;
  }) =>
    `> - **Flagged Risks**: ${total} (High ${high} · Medium ${medium} · Low ${low})`) as MessageFunction<{
    total: number;
    high: number;
    medium: number;
    low: number;
  }>,
  "security.reportAllowlisted": (({ count }: { readonly count: number }) =>
    `> - **Allowlisted**: ${count}`) as MessageFunction<{ count: number }>,
  "security.reportDenoised": (({ count }: { readonly count: number }) =>
    `> - **Denoised Temp/Build Paths**: ${count}`) as MessageFunction<{ count: number }>,
  "security.reportCategoryTitle": "## Risk Categories",
  "security.reportTableHeader": "| Rule ID | Category | Severity | Hits |",
  "security.reportNoRiskRow": "| — | No unallowlisted risks found | — | 0 |",
  "security.reportSamplesTitle": "## Redacted Risk Samples",
  "security.reportNoSamples": "No unallowlisted risk events in this window.",
  "squad.checkInNotice": (({ title, minutes }: { readonly title: string; readonly minutes: number }) =>
    `Squad check-in: "${title}" has been running for ${minutes}m with no update.`) as MessageFunction<{
    title: string;
    minutes: number;
  }>,
  "popover.pinnedOn": "Pinned · Always visible",
  "popover.pinnedOff": "Pin on top",
  "popover.doing": "DOING",
  "popover.waiting": "WAITING",
  "popover.tabProject": "By Project",
  "popover.tabStatus": "By Status",
  "popover.tabList": "List",
  "popover.openDeck": "Open Deck",
  "popover.rescan": "Rescan",
  "popover.hide": "Hide",
  "popover.empty": "No active sessions today.",
  "settings.extAccessTitle": "External Agent Access (MCP / CLI)",
  "settings.extAccessDesc": "Read-only local vault memory & note search via standalone scripts/context-layer-query.mjs (excludes private notes). Obsidian plugin releases only ship main.js/manifest.json/styles.css — place scripts/context-layer-query.mjs from the Spiral Day repo locally and replace <SPIRAL_DAY_REPO> below.",
  "settings.copySnippet": "Copy",
  "settings.snippetCopied": "Snippet copied to clipboard.",
  "settings.defaultRecordView": "Default AI record view",
  "settings.defaultRecordViewDesc": "Initial layout when expanding multi-round AI records in notes.",
  "settings.defaultPomoMinutes": "Default Pomodoro duration (minutes)",
  "settings.defaultPomoMinutesDesc": "Default minutes for custom Pomodoro reservations (1–180).",
  "settings.unboundInsertHeading": "Passive auto-log target heading",
  "settings.unboundInsertHeadingDesc": "Heading in today's Daily Note where newly discovered unbound CLI sessions are inserted.",
  "settings.dreamingEnabled": "Enable Dreaming 2.0",
  "settings.dreamingEnabledDesc": "Distill candidate memories from confirmed Daily Note tasks and Q&A resolutions.",
  "settings.memoryFolder": "Memory notes folder",
  "settings.memoryFolderDesc": "Vault directory storing one-file-per-memory Markdown notes indexed by the memory .base file.",
  "settings.securityAuditPath": "Security audit & allowlist note",
  "settings.securityAuditPathDesc": "Offline security replay report and frontmatter allowlist for live ACP guardrails.",
  "settings.menuBarBridge": "Enable macOS Menu Bar JSON bridge",
  "settings.menuBarBridgeDesc": "Atomically sync ~/.spiral-day/menubar-state.json for SwiftBar or native menu bar companion.",
});

export type InsightsCatalog = Readonly<{
  [Key in keyof typeof enInsights]: (typeof enInsights)[Key] extends (...args: infer A) => string
    ? (...args: A) => string
    : string;
}>;
