export type V2TaskStatus =
  | "TODO"
  | "DOING"
  | "DELEGATED"
  | "NEEDOK?"
  | "HITLIMIT"
  | "TOREVIEW"
  | "PAUSED"
  | "WAITING"
  | "DONE"
  | "SUSPENDED"
  | "CANCELLED";

export type TaskPriority = "A" | "B" | "C";

export type KanbanLane = "TODO" | "DOING" | "REVIEW" | "DONE";

export type RecordViewMode = "outline" | "table" | "cards" | "timeline";

export type ArchiveInsertOrder = "top" | "bottom";

export type OrganizeGroupMode = "status" | "status-detailed" | "rounds";

export type DispatchMode = "new" | "continue" | "redelegate";

export type SessionLinkClickAction = "deck" | "terminal-resume" | "ask";

export type SchedulePresetId = "early-bird" | "standard" | "night-owl" | "custom";

export type EffortLevel = "low" | "medium" | "high" | "xhigh";

export type AgentProviderId =
  | "claude"
  | "codex"
  | "antigravity"
  | "cursor"
  | "gemini-cli"
  | "opencode"
  | "hermes"
  | "grok-bot"
  | "t3-code"
  | "muse"
  | "deepseek-harness"
  | "minimax-code"
  | "qwenwork"
  | "qoder"
  | "workbuddy"
  | "kimi-code"
  | "doubao-work"
  | "teleagent"
  | "cindy"
  | "orca"
  | "trae"
  | `acp:${string}`;

export interface AgentMention {
  readonly provider: AgentProviderId;
  readonly rawProvider: string;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly rawText: string;
}

export interface TimingBlock {
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly durationMinutes: number;
  readonly tokensText?: string;
  readonly tokens?: number;
  readonly sessionLink?: SessionLinkRef;
  readonly subagentId?: string;
  readonly lineNumber: number;
  readonly rawLine: string;
}

export interface SessionLinkRef {
  readonly provider: AgentProviderId;
  readonly label: string;
  readonly uri: string;
  readonly sessionId?: string;
  readonly isSubagent?: boolean;
  readonly lineNumber: number;
  readonly rawLine: string;
}

export interface JournalRoundRecord {
  readonly roundNumber: number;
  readonly provider?: AgentProviderId;
  readonly taskSummary: string;
  readonly conclusion: string;
  readonly pinned: boolean;
  readonly tokens?: number;
  readonly lineNumber: number;
  readonly rawLine: string;
}

export interface JournalConclusionRecord {
  readonly summary: string;
  readonly provider?: AgentProviderId;
  readonly pinned: boolean;
  readonly tokens?: number;
  readonly lineNumber: number;
  readonly rawLine: string;
}

export interface QuestionBlock {
  readonly questionId?: string;
  readonly question: string;
  readonly quickOptions: readonly string[];
  readonly lineNumber: number;
  readonly rawLine: string;
}

export interface AnswerBlock {
  readonly answer: string;
  readonly lineNumber: number;
  readonly rawLine: string;
}

export interface MemoryBacklink {
  readonly target: string;
  readonly title: string;
  readonly lineNumber: number;
  readonly rawLine: string;
}

export interface MirrorRef {
  readonly rawEmbed: string;
  readonly targetNote: string;
  readonly targetBlockId: string;
  readonly lineNumber: number;
}

export interface InlineProgressInfo {
  readonly rawText: string;
  readonly percent: number;
  readonly manual: boolean;
}

export interface JournalTaskNode {
  readonly id: string;
  readonly blockId?: string;
  readonly path: string;
  readonly lineNumber: number;
  readonly endLineNumber: number;
  readonly indent: number;
  readonly bullet: "-" | "+" | "*";
  readonly status: V2TaskStatus;
  readonly priority?: TaskPriority;
  readonly title: string;
  readonly rawFirstLine: string;
  readonly timeRange?: Readonly<{ startMinutes: number; endMinutes: number }>;
  readonly estimateMinutes?: number;
  readonly inlineProgress?: InlineProgressInfo;
  readonly progressPercent: number;
  readonly mention?: AgentMention;
  readonly projectLinks: readonly string[];
  readonly skillLinks: readonly string[];
  readonly timingBlocks: readonly TimingBlock[];
  readonly sessionLinks: readonly SessionLinkRef[];
  readonly rounds: readonly JournalRoundRecord[];
  readonly conclusions?: readonly JournalConclusionRecord[];
  readonly questions: readonly QuestionBlock[];
  readonly answers: readonly AnswerBlock[];
  readonly memoryBacklinks: readonly MemoryBacklink[];
  readonly mirrorRefs: readonly MirrorRef[];
  readonly children: readonly JournalTaskNode[];
  readonly isAiLinked: boolean;
  readonly isAutoRecorded?: boolean;
  readonly tokens?: number;
}

export interface JournalFixedEvent {
  readonly id: string;
  readonly blockId?: string;
  readonly path: string;
  readonly lineNumber: number;
  readonly title: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly status?: V2TaskStatus;
  readonly source: "journal" | "calendar";
  readonly rawLine: string;
}

export interface JournalSection {
  readonly heading: string;
  readonly level: number;
  readonly startLine: number;
  readonly endLine: number;
}

export interface JournalDocument {
  readonly path: string;
  readonly frontmatter?: string;
  readonly frontmatterEndLine: number;
  readonly sections: readonly JournalSection[];
  readonly tasks: readonly JournalTaskNode[];
  readonly fixedEvents: readonly JournalFixedEvent[];
  readonly mainlineTasks: readonly JournalTaskNode[];
  readonly mainlineExceedsRecommended: boolean;
  readonly lineCount: number;
}

export interface TokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
}

export type SessionStatus =
  | "running"
  | "waiting-reply"
  | "rate-limited"
  | "unclaimed"
  | "completed"
  | "error";

export interface SessionProgressSnapshot {
  readonly completedSteps?: number;
  readonly totalSteps?: number;
  readonly currentAction?: string;
  readonly pendingApprovalTool?: string;
  readonly pendingApprovalTarget?: string;
  readonly toolCallCount?: number;
  readonly userPromptCount?: number;
}

export interface AgentSessionSummary {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly containerProvider?: AgentProviderId;
  readonly parentSessionId?: string;
  readonly title: string;
  readonly projectName?: string;
  readonly workspacePath?: string;
  readonly model?: string;
  readonly status: SessionStatus;
  readonly startedAtEpochMs: number;
  readonly lastActiveAtEpochMs: number;
  readonly activeMinutes: number;
  readonly usage: TokenUsage;
  readonly progress?: SessionProgressSnapshot;
  readonly toolCallCount?: number;
  readonly userPromptCount?: number;
  readonly boundBlockId?: string;
  readonly boundNotePath?: string;
}

export interface InnerTrackSpan {
  readonly id: string;
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly status: V2TaskStatus;
  readonly tokens?: number;
  readonly blockId?: string;
  readonly sourcePath?: string;
  readonly lineNumber?: number;
}

export interface PackedInnerTrackSpan extends InnerTrackSpan {
  readonly lane: number;
  readonly laneCount: number;
}

export interface CollaborationAgentBreakdown {
  readonly provider: AgentProviderId;
  readonly activeMinutes: number;
  readonly tokens: number | null;
  readonly spanCount: number;
}

export interface CollaborationDaySummary {
  readonly dedupActiveMinutes: number;
  readonly totalTokens: number | null;
  readonly maxConcurrency: number;
  readonly agents: readonly CollaborationAgentBreakdown[];
}

export type PomodoroPreset = 15 | 25 | "custom";

export interface PomodoroBoundTask {
  readonly id: string;
  readonly blockId?: string;
  readonly path: string;
  readonly lineNumber: number;
  readonly title: string;
  readonly estimateMinutes?: number;
}

export interface PomodoroReservationState {
  readonly active: boolean;
  readonly preset: PomodoroPreset;
  readonly plannedDurationMinutes: number;
  readonly startedAtEpochMs: number | null;
  readonly startMinutesOfDay: number | null;
  readonly paused?: boolean;
  readonly pausedAtEpochMs?: number | null;
  readonly pausedAccumulatedMs?: number;
  readonly boundTask?: PomodoroBoundTask;
  readonly completedArcs: readonly CompletedPomodoroArc[];
}

export interface CompletedPomodoroArc {
  readonly id: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly durationMinutes: number;
  readonly boundTaskTitle?: string;
  readonly boundTaskId?: string;
}

export interface DayCutoffConfig {
  readonly preset: SchedulePresetId;
  readonly startHour: number;
  readonly endHour: number;
  readonly cutoffHour: number;
}

export type TimingWriteStyle = "child-block" | "inline-prefix";

export interface CustomAcpProviderEntry {
  readonly id: `acp:${string}`;
  readonly displayName: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly sessionDir?: string;
  readonly sshHost?: string;
  readonly enabled: boolean;
}

export interface V2Settings {
  readonly schemaVersion: 1;
  readonly journalModeEnabled: boolean;
  readonly schedulePreset: SchedulePresetId;
  readonly customStartHour: number;
  readonly customEndHour: number;
  readonly dayCutoffHour: number;
  readonly defaultPomodoroMinutes: number;
  readonly pomodoroChimeEnabled: boolean;
  readonly timingWriteStyle: TimingWriteStyle;
  readonly archiveNotePath: string;
  readonly archiveInsertOrder: ArchiveInsertOrder;
  readonly notifyOnWaiting: boolean;
  readonly notifyOnReview: boolean;
  readonly sessionLinkClickAction: SessionLinkClickAction;
  readonly defaultOrganizeGroupMode: OrganizeGroupMode;
  readonly agentDeckEnabled: boolean;
  readonly passiveAutoLogEnabled: boolean;
  readonly primaryAgents: readonly AgentProviderId[];
  readonly customAcpProviders: readonly CustomAcpProviderEntry[];
  readonly maxInlineReplyChars: number;
  readonly longReplyFolder: string;
  readonly unboundInsertHeading: string;
  readonly historyWindowDays: 7 | 30 | 120;
  readonly defaultRecordView: RecordViewMode;
  readonly recordVerbosity: "concise" | "standard" | "detailed";
  readonly dreamingEnabled: boolean;
  readonly memoryFolder: string;
  readonly securityAuditNotePath: string;
  readonly menuBarBridgeEnabled: boolean;
  readonly dispatchTimeoutMs?: number;
  readonly projectAttributionOverrides?: Readonly<Record<string, string>>;
}

// Shared Waves 2-4 contracts exported from Wave 1 canonical module
export type DeckGroupMode = "project" | "status" | "list";
export type PermissionMode = "plan" | "auto" | "accept-edits" | "manual";
export type DispatchDestination = "background" | "desktop-handoff" | "terminal";
export type SquadPresetId =
  | "fullstack"
  | "debug-refactor"
  | "research-docs"
  | "deep-report"
  | "deep-writing";
export type MemoryType = "项目经验" | "事实" | "偏好" | "待验证规律";
export type MemoryState = "待审阅" | "有效" | "拒绝" | "已被替代";
export type SecuritySeverity = "high" | "medium" | "low";

export interface MemoryEntry {
  readonly slug: string;
  readonly path: string;
  readonly title: string;
  readonly type: MemoryType;
  readonly state: MemoryState;
  readonly date: string;
  readonly project?: string;
  readonly sourceLink?: string;
  readonly body: string;
  readonly fingerprint: string;
}

export interface AllowlistRule {
  readonly kind: "path" | "cmd";
  readonly pattern: string;
  readonly raw: string;
}

export interface SecurityFinding {
  readonly ruleId: string;
  readonly category: string;
  readonly severity: SecuritySeverity;
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly timestampEpochMs: number;
  readonly redactedSnippet: string;
  readonly allowlisted: boolean;
}
