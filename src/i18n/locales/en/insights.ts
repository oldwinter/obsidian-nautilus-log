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
  "dashboard.clearFilter": "Clear Filter",
  "dashboard.openPage": "Open Page",
  "dashboard.reassignProject": "Re-assign project…",
  "dashboard.sortDuration": "Duration",
  "dashboard.sortTokens": "Tokens",
  "dashboard.sortSessions": "Sessions",
  "dashboard.sortName": "Name",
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
  "settings.extAccessDesc": "Read-only local vault memory & note search via scripts/context-layer-query.mjs (excludes private notes).",
  "settings.dreamingEnabled": "Enable Dreaming 2.0",
  "settings.dreamingEnabledDesc": "Distill candidate memories from confirmed Daily Note tasks and Q&A resolutions.",
  "settings.memoryFolder": "Memory notes folder",
  "settings.memoryFolderDesc": "Vault directory storing one-file-per-memory Markdown notes indexed by 记忆.base.",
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
