import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  editorInfoField,
  editorLivePreviewField,
  MarkdownRenderChild,
  MarkdownView,
  Menu,
  Notice,
  Plugin,
  TFile,
  type Editor,
  type MarkdownFileInfo,
  type TAbstractFile,
  type WorkspaceItem,
  type WorkspaceLeaf,
} from "obsidian";
import { ObsidianJournalTextPort, type JournalEditorLike } from "./adapters/obsidian-journal-port";
import {
  ACTIVE_TASK_VIEW_TYPE,
  createActiveTaskViewFactory,
  openActiveTaskView,
} from "./adapters/active-task-view";
import {
  AGENT_DECK_VIEW_TYPE,
  AgentDeckItemView,
  createAgentDeckViewFactory,
  openAgentDeckView,
} from "./adapters/agent-deck-view";
import {
  createDashboardViewFactory,
  DASHBOARD_VIEW_TYPE,
  openDashboardView,
} from "./adapters/dashboard-view";
import { registerSpiralDayProtocolHandler } from "./adapters/protocol-handler";
import {
  ExecutionCommandRegistry,
  V2JournalCommandRegistry,
} from "./adapters/commands";
import { createLoadedMarkdownEditorResolver } from "./adapters/editor-buffer";
import { readHostDailyNoteConfiguration } from "./adapters/host-daily-note";
import { readHostLanguage } from "./adapters/host-language";
import {
  registerExecutionEditorMenu,
  registerV2DelegateEditorMenu,
  registerV2TaskEditorMenu,
} from "./adapters/editor-menu";
import { ExecutionEntryAdapter } from "./adapters/execution-entry";
import {
  insertPrimaryPlan,
  insertPrimaryPlanNoticeKey,
} from "./adapters/insert-primary-plan";
import { locatePrimaryPath, primaryNavigationMessageKey } from "./adapters/locate-primary";
import { executionOutcomeNotice, firstRunNoticeKey, showExecutionNotice } from "./adapters/notices";
import { copyPlannerSummary } from "./adapters/plan-summary";
import {
  createPlannerViewFactory,
  openPlannerView,
  PLANNER_VIEW_TYPE,
} from "./adapters/planner-view";
import { createReviewEntryPort, type ReviewEntryPort } from "./adapters/review-entry";
import { SpiralDaySettingTab } from "./adapters/settings";
import {
  ObsidianSourceNavigator,
  type SourceLocationResult,
  type SourceTaskReference,
} from "./adapters/source-navigation";
import { copyTaskMarkdownLink } from "./adapters/task-link";
import {
  handleSessionDroppedOnEditorLine,
  handleTaskDroppedOnAgent,
  type SessionDragPayload,
  type TaskDragPayload,
} from "./adapters/drag-drop-bridge";
import { MAX_PRIMARY_AGENTS, normalizePrimaryAgents } from "./agent-deck/collectors/builtin-registry";
import { isPlausibleWorkspaceDirPath } from "./agent-deck/collectors/providers/provider-helpers";
import { AcpDispatcher } from "./agent-deck/dispatch/acp-dispatcher";
import {
  composeDispatchContext,
  type VaultNoteLookupPort,
} from "./agent-deck/dispatch/context-composer";
import { AcpGuardrailEnforcer } from "./agent-deck/dispatch/guardrail-enforcer";
import {
  buildPromptDraftPath,
  materializePromptDraft,
  renderPromptDraftMarkdown,
} from "./agent-deck/dispatch/prompt-draft";
import {
  buildAgentResumeOnlyInvocation,
  collectPendingReplies,
  sendReplyAndResume,
  type PendingReplyItem,
  type ReplyActionMode,
} from "./agent-deck/dispatch/reply-router";
import { SquadOrchestrator } from "./agent-deck/dispatch/squad-orchestrator";
import { createDesktopHostPort } from "./agent-deck/host/desktop-bridge";
import type { LocalHostPort } from "./agent-deck/host/host-port";
import { createMobileNoopHostPort } from "./agent-deck/host/mobile-noop-host";
import { posixShellQuote } from "./agent-deck/host/ssh-command";
import { AgentDeckRuntime } from "./agent-deck/runtime/agent-deck-runtime";
import {
  liveAutoLoggerOptions,
  selectPassiveSessionsForSync,
  syncSessionToJournal,
} from "./agent-deck/runtime/auto-logger";
import { MenubarBridge } from "./agent-deck/runtime/menubar-bridge";
import {
  NotificationService,
  type NotificationJumpTarget,
  type NotificationSessionView,
} from "./agent-deck/runtime/notification-service";
import { TriPaneCoordinator } from "./agent-deck/runtime/tri-pane-coordinator";
import {
  buildCollaborationDashboard,
  formatCollaborationBrief,
} from "./core/dashboard-metrics";
import { calendarDayBounds, type LogicalDate } from "./core/day";
import type { DeduplicatedSession } from "./core/dedup";
import {
  createDreamingMemoryLookup,
  distillMemoriesFromNotes,
  runMemoryHealthCheck,
} from "./core/dreaming-engine";
import { parseV2ListLine } from "./core/grammar-v2";
import type { EpochInterval } from "./core/history";
import { archiveCompletedAiTasks } from "./core/journal-organizer";
import { computeAgentDeckDayMetrics, type SwimlaneHumanBlock } from "./core/metrics";
import {
  createIdlePomodoroState,
  formatDurationCompact,
  pausePomodoro,
  projectPomodoro,
  resumePomodoro,
  settlePomodoro,
  startPomodoro,
  switchPomodoroTask,
} from "./core/pomo-rail";
import type { ReviewClock } from "./core/review";
import {
  parseAllowlistFromMarkdown,
  replaySecurityAudit,
} from "./core/security-rules";
import {
  resolveDayCutoffConfig,
  resolveEffectiveLogicalDate,
  resolveHumanBlockSpan,
} from "./core/spiral-v2";
import { HUMAN_SETTABLE_STATUSES, V2_STATUS_META } from "./core/task-state";
import { splitGoalBySquadTemplate } from "./core/squad-planner";
import type {
  AgentProviderId,
  CollaborationDaySummary,
  CustomAcpProviderEntry,
  DayCutoffConfig,
  InnerTrackSpan,
  JournalDocument,
  JournalTaskNode,
  MemoryEntry,
  OrganizeGroupMode,
  PomodoroBoundTask,
  PomodoroPreset,
  PomodoroReservationState,
  SquadPresetId,
  V2Settings,
  V2TaskStatus,
} from "./core/v2-types";
import { AgentAtEditorSuggest, normalizeLineOnLeave } from "./editor/at-suggest";
import {
  appendKanbanChild,
  createFractalKanbanExtension,
  createFractalKanbanPostProcessor,
  extractKanbanParentNodes,
  KanbanBoardStateStore,
  kanbanNamespace,
  reassignKanbanCardAgent,
  refreshFractalKanbanEffect,
  type KanbanCardModel,
  type KanbanMessages,
} from "./editor/fractal-kanban";
import {
  closeActiveStatusMenu,
  createInlineWidgetsExtension,
  createInlineWidgetsPostProcessor,
  refreshInlineWidgetsEffect,
} from "./editor/inline-widgets";
import {
  createJournalDocField,
  refreshJournalWidgetsEffect,
} from "./editor/journal-doc-field";
import {
  createLineHighlighterExtension,
  pulseHighlightEditorLine,
} from "./editor/line-highlighter";
import {
  createRecordViewsExtension,
  createRecordViewsPostProcessor,
  RecordViewStateStore,
  refreshRecordViewsEffect,
  toggleRoundPin,
  type RecordExportFormat,
} from "./editor/record-views";
import { ManualReplyWatcher } from "./editor/reply-watcher";
import { enExecution } from "./i18n/locales/en/execution";
import { zhCNExecution } from "./i18n/locales/zh-CN/execution";
import { createMessages, defineLocaleNamespace } from "./i18n/resolver";
import { agentDeckNamespace, type AgentDeckMessages } from "./ui/deck/deck-view";
import { ArchiveModal } from "./ui/deck/archive-modal";
import { DispatchModal } from "./ui/deck/dispatch-modal";
import { WorkbenchModal } from "./ui/deck/workbench-modal";
import {
  insightsNamespace,
  MemoryHealthModal,
  MemoryReviewModal,
  type InsightsMessages,
} from "./ui/dreaming/memory-review-modal";
import { writeSecurityAuditReport } from "./ui/security/security-replay";
import {
  mountStatusBarPopover,
  type StatusBarPopoverController,
} from "./ui/status/status-popover";
import {
  executionClockOutContext,
  type ExecutionMessages,
  type ExecutionOutcomeContext,
} from "./ui/execution/shared-controls";
import type { ExecutionRecentTask } from "./ui/execution/timing-view";
import type { PlannerProgressIntent } from "./ui/planner/controls";
import type { TaskContextMenuAction } from "./ui/planner/day-lists";
import { playPomodoroChime } from "./ui/planner/pomo-bar";
import type { PlannerV2Snapshot } from "./ui/planner/view";
import {
  ExecutionApplication,
  type ExecutionApplicationIntent,
  type ExecutionApplicationSnapshot,
} from "./runtime/execution/application";
import type { ExecutionCommandOutcome } from "./runtime/execution/commands";
import { projectRecentTasks } from "./runtime/execution/execution-state";
import { PluginDataStore, type HostDailyNoteSeed, type PluginSettings } from "./runtime/plugin-data";
import {
  NautilusProjectionRuntime,
  type RuntimePlanProjection,
} from "./runtime/projection-runtime";
import { ReviewCoordinator } from "./runtime/review/coordinator";
import type { RuntimeSnapshot } from "./runtime/snapshots";
import {
  createZonedLocalTimeResolver,
  RealSystemClock,
  type ZonedLocalTimeResolver,
  zonedTimeParts,
} from "./runtime/system-clock";
import { V2SettingsStore } from "./runtime/v2-settings";
import { BlockWriteQueue, locateAnchoredLine } from "./workspace/block-write-queue";
import { ObsidianAtomicTextAccess, type AtomicTextAccess } from "./workspace/commit";
import { resolveDailyNotePath } from "./workspace/daily-notes";
import { HistoryIndex, type HistoryIndexSnapshot } from "./workspace/history-index";
import { WorkspaceIndex } from "./workspace/identity-index";
import {
  clearJournalParseCache,
  extractInnerTrackSpansFromJournal,
  parseJournalDocument,
  parseJournalDocumentCached,
} from "./workspace/journal-parser";
import {
  applyArchiveCompletedAiTasks,
  applyOrganizeJournalLayout,
  confirmTaskUnderReview,
  updateTaskPriority,
  updateTaskStatus,
  writePomodoroTiming,
} from "./workspace/journal-writer";
import {
  applyMemoryReviewDecision,
  ensureMemoryBaseFile,
  parseMemoryNoteMarkdown,
  saveMemoryNote,
} from "./workspace/memory-store";
import {
  resolveMirrorCard,
  syncMirrorCardStatus,
  type ResolvedMirrorCard,
} from "./workspace/mirror-sync";
import { isPrivateNote } from "./workspace/privacy-filter";
import type {
  SourceChange,
  SourceChangeListener,
  TextAccess,
  Unsubscribe,
} from "./workspace/text-access";

const executionNamespace = defineLocaleNamespace("execution", enExecution, zhCNExecution);

function isMarkdown(file: TAbstractFile): file is TFile {
  return file instanceof TFile && file.extension.toLowerCase() === "md";
}

class ObsidianVaultTextAccess implements TextAccess {
  readonly #plugin: Plugin;
  readonly #listeners = new Set<SourceChangeListener>();
  #disposed = false;

  constructor(plugin: Plugin) {
    this.#plugin = plugin;
    const emitFile = (kind: SourceChange["kind"], file: TAbstractFile): void => {
      if (isMarkdown(file)) this.#emit({ kind, path: file.path });
    };
    plugin.registerEvent(plugin.app.vault.on("create", (file) => emitFile("create", file)));
    plugin.registerEvent(plugin.app.vault.on("modify", (file) => emitFile("modify", file)));
    plugin.registerEvent(plugin.app.vault.on("delete", (file) => emitFile("delete", file)));
    plugin.registerEvent(plugin.app.vault.on("rename", (file, oldPath) => {
      if (isMarkdown(file) || oldPath.toLowerCase().endsWith(".md")) {
        this.#emit({ kind: "rename", path: file.path, oldPath });
      }
    }));
    plugin.registerEvent(plugin.app.workspace.on("editor-change", (_editor, info) => {
      if (info.file) this.#emit({ kind: "editor", path: info.file.path });
    }));
    plugin.registerEvent(plugin.app.metadataCache.on("changed", (file) => {
      this.#emit({ kind: "cache", path: file.path });
    }));
  }

  async listMarkdownPaths(signal?: AbortSignal): Promise<readonly string[]> {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    return Object.freeze(this.#plugin.app.vault.getMarkdownFiles()
      .map((file) => file.path)
      .sort((left, right) => left.localeCompare(right)));
  }

  async readText(path: string, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    const file = this.#plugin.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") return undefined;
    const sourceText = await this.#plugin.app.vault.cachedRead(file);
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    return sourceText;
  }

  onChange(listener: SourceChangeListener): Unsubscribe {
    if (this.#disposed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  dispose(): void {
    this.#disposed = true;
    this.#listeners.clear();
  }

  #emit(change: SourceChange): void {
    if (this.#disposed) return;
    const immutable = Object.freeze({ ...change });
    for (const listener of [...this.#listeners]) listener(immutable);
  }
}

function sameDate(left: LogicalDate, right: LogicalDate): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

function resolveLocalMinuteEpoch(
  date: LogicalDate,
  minute: number,
  timeZone: string,
): number | undefined {
  if (!Number.isInteger(minute) || minute < 0 || minute > 24 * 60) return undefined;
  const normalized = new Date(Date.UTC(date.year, date.month - 1, date.day, 0, minute));
  const target = Object.freeze({
    year: normalized.getUTCFullYear(),
    month: normalized.getUTCMonth() + 1,
    day: normalized.getUTCDate(),
    hour: normalized.getUTCHours(),
    minute: normalized.getUTCMinutes(),
  });
  const targetWall = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute);
  let candidate = targetWall;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = zonedTimeParts(candidate, timeZone);
    const observedWall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    const delta = targetWall - observedWall;
    if (delta === 0) return candidate;
    candidate += delta;
  }
  return undefined;
}

function hostContextFor(leaf: WorkspaceLeaf, rightSplit: WorkspaceItem): "main" | "sidebar" {
  let current: WorkspaceItem | undefined = leaf;
  while (current) {
    if (current === rightSplit) return "sidebar";
    current = current.parent;
  }
  return "main";
}

class ExecutionActivationRejected extends Error {
  override readonly name = "ExecutionActivationRejected";
}

export default class SpiralDayPlugin extends Plugin {
  #textAccess: ObsidianVaultTextAccess | undefined;
  #atomicAccess: AtomicTextAccess | undefined;
  #pluginData: PluginDataStore | undefined;
  #hostDailyNote: HostDailyNoteSeed | undefined;
  #clock: RealSystemClock | undefined;
  #localTimeResolver: ZonedLocalTimeResolver | undefined;
  #workspaceIndex: WorkspaceIndex | undefined;
  #projectionRuntime: NautilusProjectionRuntime | undefined;
  #historyIndex: HistoryIndex | undefined;
  #historyUnsubscribe: Unsubscribe | undefined;
  #reviewCoordinator: ReviewCoordinator | undefined;
  #reviewPort: ReviewEntryPort | undefined;
  #reviewDate: LogicalDate | undefined;
  #messages: ExecutionMessages | undefined;
  #sourceNavigator: ObsidianSourceNavigator | undefined;
  #execution: ExecutionApplication | undefined;
  #suspendedExecution: ExecutionApplication | undefined;
  #executionEntry: ExecutionEntryAdapter | undefined;
  #commands: ExecutionCommandRegistry | undefined;
  #v2Commands: V2JournalCommandRegistry | undefined;
  #v2Queue: BlockWriteQueue | undefined;
  #v2Settings: V2SettingsStore | undefined;
  #v2SettingsUnsub: Unsubscribe | undefined;
  #lastAgentDeckEnabled: boolean | undefined;
  #lastMenuBarBridgeEnabled: boolean | undefined;
  #passiveToggleInFlight = false;
  #passiveSyncInFlight = false;
  #passiveAutoLogEnabledAtEpochMs: number | undefined;
  #v2TextPort: ObsidianJournalTextPort | undefined;
  #v2JournalDoc: JournalDocument | undefined;
  readonly #v2HistoricalJournalCache = new Map<string, JournalDocument>();
  readonly #v2HistoricalJournalLoading = new Set<string>();
  readonly #resolvedMirrorsCache = new Map<string, readonly ResolvedMirrorCard[]>();
  readonly #mirrorHydratingKeys = new Set<string>();
  #lastEditedCursorLine: Readonly<{ path: string; lineNumber: number; text: string }> | undefined;
  #hostPort: LocalHostPort | undefined;
  #agentDeckRuntime: AgentDeckRuntime | undefined;
  #agentDeckUnsubscribe: Unsubscribe | undefined;
  #agentDeckRibbon: HTMLElement | undefined;
  #acpDispatcher: AcpDispatcher | undefined;
  #guardrailEnforcer: AcpGuardrailEnforcer | undefined;
  #menubarBridge: MenubarBridge | undefined;
  #notificationService: NotificationService | undefined;
  #statusPopover: StatusBarPopoverController | undefined;
  #statusPopoverLocaleUnsub: Unsubscribe | undefined;
  #squadOrchestrator: SquadOrchestrator | undefined;
  #triPane: TriPaneCoordinator | undefined;
  #triPaneUnsubs: Array<() => void> = [];
  #kanbanStateStore: KanbanBoardStateStore | undefined;
  #recordViewStateStore: RecordViewStateStore | undefined;
  #replyWatcher: ManualReplyWatcher | undefined;
  #lastActiveReplyPath: string | undefined;
  #activeHighlightDispose: (() => void) | undefined;
  #pomodoroState: PomodoroReservationState = createIdlePomodoroState();
  #pomodoroTimer: ReturnType<typeof setInterval> | undefined;
  readonly #v2Listeners = new Set<() => void>();
  #plannerRibbon: HTMLElement | undefined;
  #executionUnsubscribe: Unsubscribe | undefined;
  #editorForPath: ((path: string) => JournalEditorLike | undefined) | undefined;
  #planConnection: ReturnType<NautilusProjectionRuntime["connect"]> | undefined;
  #planSnapshot: RuntimeSnapshot<RuntimePlanProjection> | undefined;
  readonly #planListeners = new Set<(snapshot: RuntimeSnapshot<RuntimePlanProjection>) => void>();
  readonly #recentListeners = new Set<(recent: readonly ExecutionRecentTask[]) => void>();
  #reviewListenersCount = 0;
  #historyRefreshQueued = false;
  #historyRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  #intentSequence = 0;
  #stopping = false;

  override async onload(): Promise<void> {
    this.#textAccess = new ObsidianVaultTextAccess(this);
    const editorResolver = createLoadedMarkdownEditorResolver(this.app.workspace);
    this.#editorForPath = editorResolver.editorForPath;
    this.registerEvent(this.app.workspace.on("file-open", editorResolver.onFileOpen));
    this.#atomicAccess = new ObsidianAtomicTextAccess({
      text: this.#textAccess,
      vault: this.app.vault,
      fileForPath: (path) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        return file instanceof TFile ? file : undefined;
      },
      editorForPath: editorResolver.editorForPath,
    });
    const hostDailyNote = await readHostDailyNoteConfiguration(this.app);
    if (this.#stopping) return;
    this.#hostDailyNote = hostDailyNote;
    this.#pluginData = new PluginDataStore({
      load: () => this.loadData(),
      save: (data) => this.saveData(data),
    }, {
      hostLanguage: readHostLanguage(),
      ...(hostDailyNote ? { hostDailyNote } : {}),
    });
    this.#clock = new RealSystemClock();
    this.#configureLocalTimeResolver(this.#clock.timeZone());
    this.#workspaceIndex = new WorkspaceIndex(this.#atomicAccess, {
      clockParsing: { resolveLocalTime: this.#requireLocalTimeResolver().resolve },
    });
    this.#projectionRuntime = new NautilusProjectionRuntime({
      access: this.#atomicAccess,
      pluginData: this.#pluginData,
      clock: this.#clock,
    });
    await this.#projectionRuntime.start();
    if (this.#stopping) {
      await this.#projectionRuntime.stop().catch(() => undefined);
      return;
    }
    this.#messages = createMessages({
      locale: this.#pluginData.data.settings.language,
      namespaces: { execution: executionNamespace },
    });
    this.#historyIndex = new HistoryIndex(this.#atomicAccess);
    this.#historyUnsubscribe = this.#historyIndex.subscribe((snapshot) => this.#onHistorySnapshot(snapshot));
    this.#reviewCoordinator = new ReviewCoordinator(this.#historyIndex);
    this.#sourceNavigator = new ObsidianSourceNavigator({
      app: this.app,
      locateTask: (target) => this.#locateTask(target),
      unavailableMessage: (code) => this.#navigationMessage(code),
    });
    this.#v2Queue = new BlockWriteQueue();
    const initialV2Seed =
      this.#pluginData.data.v2
      ?? Object.freeze({
        customStartHour: this.#pluginData.data.settings.chartStartHour,
        customEndHour: this.#pluginData.data.settings.chartEndHour,
      });
    this.#v2Settings = new V2SettingsStore(
      initialV2Seed,
      async (next) => {
        if (this.#stopping || !this.#pluginData) return;
        await this.#pluginData.saveV2Settings(next);
      },
    );
    this.#connectTodayPlan();
    this.#reviewPort = createReviewEntryPort({
      dispatch: (intent) => this.#dispatchExecution(intent, false),
      executionSnapshot: () => this.#requireExecution().snapshot,
      subscribeExecution: (listener) => this.#requireExecution().subscribe(listener),
      reviewSnapshot: () => this.#requireReview().snapshot,
      subscribeReview: (listener) => {
        this.#reviewListenersCount += 1;
        this.#syncPlanConnectionVisibility();
        const unsubscribe = this.#requireReview().subscribe(listener);
        if (this.#historyIndex?.snapshot.state !== "current") {
          this.#requestReviewRefresh();
        }
        return () => {
          unsubscribe();
          this.#reviewListenersCount = Math.max(0, this.#reviewListenersCount - 1);
          this.#syncPlanConnectionVisibility();
        };
      },
      navigateTask: async (target, location) => {
        await this.#requireNavigator().openTask(target, location);
      },
      copyLink: (target, label) => copyTaskMarkdownLink({
        app: this.app,
        target,
        label,
      }),
      notify: (message, timeoutMs) => new Notice(message, timeoutMs),
      today: () => this.#effectiveTodayDate(),
      openDailyNote: async (date) => {
        const pluginData = this.#pluginData;
        if (!pluginData) return;
        const resolved = resolveDailyNotePath(date, {
          folder: pluginData.data.settings.dailyNoteFolder,
          format: pluginData.data.settings.dailyNoteFormat,
        });
        await this.#requireNavigator().openPrimary(resolved.ok ? resolved.path : null);
      },
      selectDate: async (date) => {
        this.#reviewDate = date ? Object.freeze({ ...date }) : undefined;
        await this.#refreshReview();
      },
      refresh: () => this.#refreshReview(),
      tick: () => {
        const coordinator = this.#requireReview();
        const clock = this.#requireClock();
        const execution = this.#requireExecution().snapshot;
        const sample = clock.sample();
        const today = this.#effectiveTodayDate();
        if (!execution.writeBlocked && !this.#reviewDate && coordinator.snapshot.state === "ready"
          && !sameDate(coordinator.snapshot.displayedDate, today)) {
          this.#requestReviewRefresh();
          return;
        }
        const outcome = coordinator.advance({
          nowEpochMilliseconds: sample.wallEpochMs,
          timeZone: sample.timeZone,
          writeBlocked: execution.writeBlocked,
        });
        if (outcome === "refresh-required") {
          this.#configureLocalTimeResolver(sample.timeZone);
          void this.#requireExecution().refresh().catch((error: unknown) => {
            console.error("Spiral Day Review clock refresh", error);
          });
        }
      },
      intentId: () => this.#intentId("review"),
      messages: this.#messages,
      addDisposer: (dispose) => this.register(dispose),
      insertPrimaryPlan: () => this.#insertPrimaryPlan(),
    });

    this.#v2TextPort = new ObsidianJournalTextPort({
      vault: this.app.vault,
      isFile: (entry): entry is TFile => entry instanceof TFile,
      editorForPath: editorResolver.editorForPath,
    });
    this.#pomodoroState = createIdlePomodoroState();
    this.#hostPort =
      typeof globalThis !== "undefined" && "process" in globalThis
        ? createDesktopHostPort()
        : createMobileNoopHostPort();
    this.#agentDeckRuntime = new AgentDeckRuntime({
      host: this.#hostPort,
      getSettings: () => this.#v2Settings!.settings,
      now: () => this.#requireClock().now(),
      minutesOfDay: (epochMs) => {
        const parts = zonedTimeParts(epochMs, this.#requireClock().timeZone());
        return parts.hour * 60 + parts.minute;
      },
      humanBlocks: () => this.#collectTodayHumanBlocks(),
    });
    this.#guardrailEnforcer = new AcpGuardrailEnforcer({
      textPort: this.#v2TextPort,
      getAuditNotePath: () => this.#v2Settings!.settings.securityAuditNotePath,
      getLocale: () => this.#requireMessages().locale,
    });
    this.#acpDispatcher = new AcpDispatcher({
      host: this.#hostPort,
      queue: this.#v2Queue,
      textPort: this.#v2TextPort,
      guardrails: this.#guardrailEnforcer,
      getTimeoutMs: () => this.#v2Settings?.settings.dispatchTimeoutMs ?? 900_000,
      now: () => this.#requireClock().now(),
    });
    this.#menubarBridge = new MenubarBridge({
      host: this.#hostPort,
      runtime: this.#agentDeckRuntime,
      getVaultName: () => (typeof this.app.vault.getName === "function" ? this.app.vault.getName() : "Vault"),
      isEnabled: () => this.#v2Settings?.settings.menuBarBridgeEnabled === true,
      getLocale: () => this.#requireMessages().locale,
      resolveLineNumber: (path, blockId) => this.#resolveBlockLineNumber(path, blockId),
      now: () => this.#requireClock().now(),
    });
    this.#lastAgentDeckEnabled = this.#v2Settings.settings.agentDeckEnabled;
    this.#lastMenuBarBridgeEnabled = this.#v2Settings.settings.menuBarBridgeEnabled;
    if (this.#lastMenuBarBridgeEnabled) {
      this.#menubarBridge.start();
    }
    this.#v2SettingsUnsub = this.#v2Settings.subscribe((next) => {
      if (this.#stopping) return;
      this.#onV2SettingsChanged(next);
    });
    this.#squadOrchestrator = new SquadOrchestrator({
      dispatcher: this.#acpDispatcher,
      queue: this.#v2Queue,
      textPort: this.#v2TextPort,
      onCheckIn: (_runId, activeSubtasks) => {
        if (this.#stopping || activeSubtasks.length === 0) return;
        const msg = this.#insightsMessages().t("insights", "squad.checkInNotice", {
          title: activeSubtasks[0]!,
          minutes: 15,
        });
        new Notice(msg, 6_000);
        this.#emitV2();
      },
      now: () => this.#requireClock().now(),
    });
    this.#kanbanStateStore = new KanbanBoardStateStore();
    this.#recordViewStateStore = new RecordViewStateStore({
      defaultMode: this.#v2Settings.settings.defaultRecordView,
      defaultCollapsed: true,
    });
    this.#triPane = new TriPaneCoordinator({
      debounceMs: 50,
      onOpenLine: async (path, lineNumber) => {
        await this.#requireNavigator().openLine(path, lineNumber);
      },
      now: () => this.#requireClock().now(),
    });
    this.#triPaneUnsubs.push(
      this.#triPane.subscribePlanner(() => {
        if (!this.#stopping) this.#emitV2();
      }),
      this.#triPane.subscribeDeck(() => {
        if (!this.#stopping) this.#rerenderOpenAgentDeckLeaves();
      }),
      this.#triPane.subscribeHighlight((event) => {
        if (this.#stopping) return;
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const cmView = (activeView?.editor as unknown as { cm?: { dispatch(tr: unknown): void } } | undefined)?.cm;
        if (cmView && activeView?.file?.path === event.path) {
          this.#activeHighlightDispose?.();
          this.#activeHighlightDispose = pulseHighlightEditorLine(cmView, event.lineNumber);
        }
      }),
    );
    this.#replyWatcher = new ManualReplyWatcher({
      debounceMs: 800,
      onNewManualReply: async (reply) => {
        if (this.#stopping || !this.#hostPort || !this.#v2Queue || !this.#v2TextPort) return;
        const item: PendingReplyItem = Object.freeze({
          id: reply.key,
          sessionId: reply.sessionId ?? reply.parentBlockId ?? `line-${reply.parentTaskLineNumber}`,
          provider: reply.provider,
          title: reply.parentTaskTitle,
          question: reply.question,
          quickOptions: Object.freeze([]),
          sourcePath: reply.path,
          lineNumber: reply.parentTaskLineNumber,
          ...(reply.parentBlockId ? { blockId: reply.parentBlockId } : {}),
          questionLineNumber: reply.questionLineNumber,
        });
        const outcome = await sendReplyAndResume(
          {
            host: this.#hostPort,
            queue: this.#v2Queue,
            textPort: this.#v2TextPort,
            ...(this.#guardrailEnforcer ? { guardrails: this.#guardrailEnforcer } : {}),
            customAcpByProvider: (provider) =>
              this.#v2Settings?.settings.customAcpProviders.find((c) => c.id === provider),
            getTimeoutMs: () => this.#v2Settings?.settings.dispatchTimeoutMs ?? 900_000,
          },
          item,
          reply.answer,
          "send-and-resume",
        );
        if (!outcome.ok && outcome.error) {
          new Notice(outcome.error, 5_000);
        }
        return outcome.ok;
      },
    });
    this.registerEvent(
      this.app.workspace.on("editor-change", (editor, info) => {
        if (this.#stopping || !info.file) return;
        const path = info.file.path;
        this.#invalidateHistoricalCacheForPath(path);
        this.#lastActiveReplyPath = path;
        const text = editor.getValue();
        const cursorLine = typeof editor.getCursor === "function" ? editor.getCursor().line : undefined;
        void this.#replyWatcher?.onDocumentChanged(path, text, cursorLine).catch(() => undefined);
        this.#triPane?.notifyJournalMutated(path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!this.#stopping && file instanceof TFile) this.#invalidateHistoricalCacheForPath(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!this.#stopping && file instanceof TFile) this.#invalidateHistoricalCacheForPath(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (this.#stopping) return;
        this.#invalidateHistoricalCacheForPath(oldPath);
        if (file instanceof TFile) this.#invalidateHistoricalCacheForPath(file.path);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (this.#stopping || !file || !(file instanceof TFile) || file.extension !== "md") return;
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const editorText = activeView?.file?.path === file.path ? activeView.editor?.getValue() : undefined;
        if (typeof editorText === "string") {
          this.#replyWatcher?.seedDocument(file.path, editorText);
          return;
        }
        void this.app.vault.cachedRead(file)
          .then((content) => {
            if (!this.#stopping) this.#replyWatcher?.seedDocument(file.path, content);
          })
          .catch(() => undefined);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        if (this.#stopping) return;
        const currentPath = this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path;
        if (this.#lastActiveReplyPath && this.#lastActiveReplyPath !== currentPath) {
          const prevPath = this.#lastActiveReplyPath;
          void this.#replyWatcher?.flushPending(prevPath).catch(() => undefined);
        }
        this.#lastActiveReplyPath = currentPath;
      }),
    );
    this.registerEditorSuggest(
      new AgentAtEditorSuggest({
        app: this.app,
        getInstalledProviders: () => this.#agentDeckRuntime?.snapshot.installedProviders ?? [],
        getCustomAcpProviders: () => this.#v2Settings?.settings.customAcpProviders ?? [],
        getLocale: () => this.#requireMessages().locale,
      }),
    );
    const resolveEditorFilePath = (state?: EditorState): string | undefined => {
      if (state && editorInfoField) {
        try {
          const info = state.field(editorInfoField, false);
          if (info?.file?.path) return info.file.path;
        } catch {
          // Fall back to active view below when editorInfoField is absent
        }
      }
      return this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path;
    };
    const sharedJournalDocField = createJournalDocField(resolveEditorFilePath);
    const replyCursorListener = EditorView.updateListener.of((update) => {
      if (this.#stopping) return;
      const path = resolveEditorFilePath(update.state);
      if (!path) return;
      const cursorLine = update.state.doc.lineAt(update.state.selection.main.head).number - 1;
      const currentLineText = update.state.doc.line(cursorLine + 1).text;
      const prev = this.#lastEditedCursorLine;
      const leftPreviousLine = Boolean(prev && prev.path === path && prev.lineNumber !== cursorLine);
      if (leftPreviousLine && prev && this.#v2Queue && this.#v2TextPort) {
        const left = prev;
        this.#lastEditedCursorLine = update.docChanged
          ? Object.freeze({ path, lineNumber: cursorLine, text: currentLineText })
          : undefined;
        const parsedDoc = update.state.field(sharedJournalDocField, false);
        const section = parsedDoc?.sections.find(
          (s) => left.lineNumber >= s.startLine && left.lineNumber <= s.endLine,
        );
        const underTodos = Boolean(section && /todo|待办/i.test(section.heading));
        void normalizeLineOnLeave(
          this.#v2Queue,
          this.#v2TextPort,
          left.path,
          left.lineNumber,
          underTodos,
          left.text,
        ).catch(() => undefined);
      } else if (update.docChanged) {
        this.#lastEditedCursorLine = Object.freeze({ path, lineNumber: cursorLine, text: currentLineText });
      }
      if ((!update.docChanged && update.selectionSet) || (update.docChanged && leftPreviousLine)) {
        void this.#replyWatcher?.onCursorMoved(path, cursorLine).catch(() => undefined);
      }
    });
    this.registerEditorExtension([
      sharedJournalDocField,
      createLineHighlighterExtension(),
      createInlineWidgetsExtension({
        journalDocField: sharedJournalDocField,
        livePreviewField: editorLivePreviewField,
        getActiveFilePath: () => this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path,
        getActiveSessions: () => this.#agentDeckRuntime?.snapshot.todaySessions ?? [],
        getDispatchJobs: () => this.#acpDispatcher?.jobs ?? [],
        getLocale: () => this.#requireMessages().locale,
        subscribeExternal: (onChange) => {
          const unsubDeck = this.#agentDeckRuntime?.subscribe(() => onChange());
          const unsubDisp = this.#acpDispatcher?.subscribe(() => onChange());
          return () => {
            unsubDeck?.();
            unsubDisp?.();
          };
        },
        onDispatchLine: (payload, shiftKey) => {
          if (shiftKey) {
            const defaultProvider = this.#v2Settings?.settings.primaryAgents[0] ?? "claude";
            return this.#onTaskDroppedOnAgent(payload, defaultProvider, false);
          }
          return this.#openDispatchModalForTask(payload);
        },
        onSelectStatus: (path, lineNumber, nextStatus) =>
          this.#selectTaskStatusAtLine(path, lineNumber, nextStatus),
        onOpenSessionLink: (sessionId) => {
          void this.#handleSessionLinkClick(sessionId).catch((error) => this.#reportError(error));
        },
        onFocusSession: (sessionId) => {
          void this.#focusSessionInAgentDeck(sessionId).catch((error) => this.#reportError(error));
        },
        getNowMinutes: () => this.#currentLocalMinutesOfDay(),
        onCancelJob: (jobId) => {
          this.#acpDispatcher?.cancel(jobId);
        },
        onRetryJob: async (jobId) => {
          await this.#acpDispatcher?.retry(jobId);
        },
        onDismissJob: (jobId) => {
          this.#acpDispatcher?.dismiss(jobId);
        },
        onSessionDroppedOnLine: (path, lineNumber, session, altKey) =>
          this.#handleSessionDroppedOnLine(path, lineNumber, session, altKey),
      }),
      createFractalKanbanExtension({
        journalDocField: sharedJournalDocField,
        livePreviewField: editorLivePreviewField,
        stateStore: this.#kanbanStateStore,
        getActiveFilePath: () => this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path,
        getLocale: () => this.#requireMessages().locale,
        getAvailableProviders: () =>
          (this.#agentDeckRuntime?.snapshot.installedProviders ?? [])
            .filter((p) => p.installed)
            .map((p) => p.catalog.id),
        getResolvedMirrors: (parentNode) => this.#getResolvedMirrorsSync(parentNode),
        onMoveCardStatus: (card, nextStatus) => this.#moveKanbanCardStatus(card, nextStatus),
        onReassignCardAgent: (card, nextProvider) =>
          this.#reassignKanbanCardAgent(card, nextProvider),
        onQuickAddChild: (parentNode, title, provider) =>
          this.#quickAddKanbanChild(parentNode, title, provider),
        onBulkUpdateStatus: (cards, nextStatus) => this.#bulkUpdateKanbanCards(cards, nextStatus),
        onOpenWorkbench: (parentNode) => this.#openSquadWorkbenchModal(parentNode.title, parentNode.title),
        onJumpToCard: async (card) => {
          if (card.lineNumber !== undefined) {
            await this.#triPane?.navigateToJournalLine(card.sourcePath, card.lineNumber);
          }
        },
      }),
      createRecordViewsExtension({
        journalDocField: sharedJournalDocField,
        livePreviewField: editorLivePreviewField,
        stateStore: this.#recordViewStateStore,
        getActiveFilePath: () => this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path,
        getLocale: () => this.#requireMessages().locale,
        onTogglePin: async (path, round) => {
          if (!this.#v2Queue || !this.#v2TextPort) return;
          const outcome = await toggleRoundPin(
            this.#v2Queue,
            this.#v2TextPort,
            path,
            round.lineNumber,
            round.rawLine,
          );
          if (!outcome.ok) {
            new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
            return;
          }
          this.#triPane?.notifyJournalMutated(path, round.lineNumber);
        },
        onDelegateRound: (task) =>
          this.#openDispatchModalForTask(
            {
              path: task.path,
              lineNumber: task.lineNumber,
              title: task.title,
              ...(task.blockId ? { blockId: task.blockId } : {}),
            },
            task.mention?.provider ?? task.sessionLinks[0]?.provider,
          ),
        onOpenSession: async (task) => {
          const link = task.sessionLinks[0];
          const found = this.#agentDeckRuntime?.snapshot.allSessions.find(
            (s) => s.sessionId === link?.sessionId,
          );
          if (found) {
            await this.#openSessionTarget(found);
          } else {
            new Notice(
              this.#kanbanMessages().t("kanban", "records.sessionNotFoundNotice", {
                id: link?.sessionId ?? task.title,
              }),
              4_000,
            );
          }
        },
        onExport: (format, content, task) => this.#exportRecordView(format, content, task),
        onFocusSession: (sessionId) => {
          void this.#focusSessionInAgentDeck(sessionId).catch((error) => this.#reportError(error));
        },
      }),
      replyCursorListener,
    ]);
    const createReadingRenderChild = (
      el: HTMLElement,
      onLoad: () => void,
      onUnload: () => void,
    ): MarkdownRenderChild =>
      new (class extends MarkdownRenderChild {
        override onload(): void {
          onLoad();
        }
        override onunload(): void {
          onUnload();
        }
      })(el);
    const subscribeLocale = (listener: () => void): (() => void) =>
      this.#requireMessages().subscribe(listener);
    this.registerMarkdownPostProcessor(createInlineWidgetsPostProcessor({
      onOpenSessionLink: (sessionId) => {
        void this.#handleSessionLinkClick(sessionId).catch((error) => this.#reportError(error));
      },
    }));
    this.registerMarkdownPostProcessor(
      createFractalKanbanPostProcessor(
        this.#kanbanStateStore,
        () => this.#requireMessages().locale,
        (parentNode) => this.#getResolvedMirrorsSync(parentNode),
        createReadingRenderChild,
        subscribeLocale,
      ),
    );
    this.registerMarkdownPostProcessor(
      createRecordViewsPostProcessor(
        this.#recordViewStateStore,
        () => this.#requireMessages().locale,
        createReadingRenderChild,
        (format, content, task) => this.#exportRecordView(format, content, task),
        subscribeLocale,
        (sessionId) => {
          void this.#focusSessionInAgentDeck(sessionId).catch((error) => this.#reportError(error));
        },
      ),
    );
    this.#agentDeckUnsubscribe = this.#agentDeckRuntime.subscribe((snap) => {
      if (this.#stopping) return;
      this.#triPane?.notifySessionsUpdated();
      this.#emitV2();
      this.#processNotificationSnapshot(snap.todaySessions);
      if (this.#v2Settings?.settings.passiveAutoLogEnabled && snap.todaySessions.length > 0) {
        void this.#syncPassiveSessionsToDaily(snap.todaySessions).catch((error) =>
          this.#reportError(error),
        );
      }
    });
    const createAgentDeckView = createAgentDeckViewFactory({
      runtime: this.#agentDeckRuntime,
      getSettings: () => this.#v2Settings!.settings,
      locale: () => this.#requireMessages().locale,
      subscribeLocale: (listener) => this.#requireMessages().subscribe(listener),
      subscribeSettings: (listener) => this.#v2Settings!.subscribe(() => listener()),
      onOrganizeLayout: () => this.#organizeCurrentJournalLayout(),
      onOrganizeJournal: (mode) => this.#organizeCurrentJournalLayout(mode),
      onArchiveCompleted: () => this.#archiveCompletedAiFromToday(),
      onJumpToDoing: () => this.#jumpToDoingTask(),
      onSelectSession: (session) => this.#openSessionTarget(session),
      onOpenWorkspaceFolder: async (workspacePath) => {
        await this.#hostPort?.openExternalPath(workspacePath);
      },
      onOpenWorkbench: () => this.#openSquadWorkbenchModal(),
      onOpenDashboard: async () => {
        await openDashboardView(this.app);
      },
      onOpenSettings: () => this.#openPluginSettingsTab(),
      onTogglePrimaryAgent: (provider) => this.#togglePrimaryAgent(provider),
      onAddCustomAcp: (config) => this.#addCustomAcpProvider(config),
      onTogglePassiveAutoLog: (enabled) => this.#setPassiveAutoLog(enabled),
      onSelectHistoryDate: (dateKey) => this.#openPlannerForDateKey(dateKey),
      getPendingReplies: () =>
        collectPendingReplies(
          this.#agentDeckRuntime?.snapshot.allSessions ?? [],
          this.#v2JournalDoc,
        ),
      onJumpToSource: (path, lineNumber) => this.#triPane?.navigateToJournalLine(path, lineNumber),
      onSubmitReply: (item, answerText, mode) => this.#submitInboxReply(item, answerText, mode),
      onTaskDroppedOnAgent: (payload, provider, shiftKey) =>
        this.#onTaskDroppedOnAgent(payload, provider, shiftKey),
    });
    this.registerView(AGENT_DECK_VIEW_TYPE, (leaf) => {
      // Populate today's V2 journal on mount so the Human swimlane works even when the
      // Spiral Planner was never opened (the read is deferred until a view actually opens).
      void this.#refreshV2Journal();
      return createAgentDeckView(leaf);
    });
    this.registerView(DASHBOARD_VIEW_TYPE, createDashboardViewFactory({
      runtime: this.#agentDeckRuntime,
      getSettings: () => this.#v2Settings!.settings,
      locale: () => this.#requireMessages().locale,
      subscribeLocale: (listener) => this.#requireMessages().subscribe(listener),
      subscribeSettings: (listener) => this.#v2Settings!.subscribe(() => listener()),
      now: () => this.#requireClock().now(),
      onOpenDeck: async () => {
        await openAgentDeckView(this.app);
      },
      onCopyBrief: (briefMarkdown) =>
        this.#copyTextToClipboard(
          briefMarkdown,
          this.#insightsMessages().t("insights", "dashboard.noticeCopiedBrief"),
        ),
      onSelectHeatmapDate: (dateKey) => this.#openPlannerForDateKey(dateKey),
      onOpenProjectPage: async (projectName) => {
        const note = await this.#vaultNoteLookup().readNoteByLink(projectName);
        if (note) {
          await this.#triPane?.navigateToJournalLine(note.path, 0);
        } else {
          new Notice(
            this.#insightsMessages().t("insights", "dashboard.pageNotFound", { name: projectName }),
            4_000,
          );
        }
      },
      onJumpToSession: async (notePath, blockId) => {
        await this.#jumpToNoteBlock(notePath, blockId);
      },
      onOverrideProjectAttribution: (sessionOrWorkspaceKey, newProjectName) =>
        this.#overrideProjectAttribution(sessionOrWorkspaceKey, newProjectName),
    }));
    if (typeof this.addStatusBarItem === "function") {
      const statusItemEl = this.addStatusBarItem();
      const popoverHostEl = statusItemEl.ownerDocument?.body;
      if (popoverHostEl) {
        this.#statusPopover = mountStatusBarPopover({
          statusItemEl,
          popoverHostEl,
          runtime: this.#agentDeckRuntime,
          locale: this.#requireMessages().locale,
          getPendingReplyCount: () =>
            collectPendingReplies(
              this.#agentDeckRuntime?.snapshot.allSessions ?? [],
              this.#v2JournalDoc,
            ).length,
          onOpenDeck: async () => {
            await openAgentDeckView(this.app);
          },
          onRescan: () => this.#scanAgentSessionsCommand(),
          onSelectSession: (session) => this.#openSessionTarget(session),
          onFocusSession: (sessionId) => {
            void this.#focusSessionInAgentDeck(sessionId).catch((error) => this.#reportError(error));
          },
        });
        this.#statusPopoverLocaleUnsub = this.#requireMessages().subscribe((locale) => {
          this.#statusPopover?.setLocale(locale);
        });
      }
    }
    registerSpiralDayProtocolHandler(this, {
      openDeck: async () => {
        await openAgentDeckView(this.app);
      },
      rescan: () => this.#scanAgentSessionsCommand(),
      openDashboard: async () => {
        await openDashboardView(this.app);
      },
      openWorkbench: () => this.#openSquadWorkbenchModal(),
      jumpToLine: async (file, line) => {
        if (this.#triPane) await this.#triPane.navigateToJournalLine(file, line);
        else await this.#requireNavigator().openLine(file, line);
      },
      onFocusSession: (sessionId) => this.#focusSessionInAgentDeck(sessionId),
      onError: (error) => this.#reportError(error),
    });
    this.registerView(PLANNER_VIEW_TYPE, createPlannerViewFactory({
      runtime: this.#projectionRuntime,
      defaultLogicalDate: () => this.#effectiveTodayDate(),
      copySummary: async (summary) => {
        const outcome = await copyPlannerSummary({ summary });
        new Notice(
          this.#requireMessages().t(
            "planner",
            outcome === "copied" ? "announcement.summaryCopied" : "announcement.summaryCopyFailed",
          ),
          3_000,
        );
        return outcome;
      },
      insertPrimaryPlan: () => this.#insertPrimaryPlan(),
      openPrimary: async (path) => {
        await this.#requireNavigator().openPrimary(path);
      },
      dispatchPlannerProgress: (intent) => this.#dispatchPlannerProgress(intent),
      onNavigateDate: (target, current) => this.#navigatePlannerDate(target, current),
      locale: () => this.#requireMessages().locale,
      subscribeLocale: (listener) => this.#requireMessages().subscribe(listener),
      v2: {
        getSnapshot: (logicalDate) => this.#currentV2Snapshot(logicalDate),
        subscribe: (listener) => this.#subscribeV2(listener),
        onStartPomodoro: (preset, customMinutes, boundTask) =>
          this.#startV2Pomodoro(preset, customMinutes, boundTask),
        onTogglePausePomodoro: () => this.#togglePauseV2Pomodoro(),
        onStopPomodoro: () => this.#stopV2Pomodoro(false),
        onJumpToLine: async (path, lineNumber) => {
          if (this.#triPane) {
            await this.#triPane.navigateToJournalLine(path, lineNumber);
          } else {
            await this.#requireNavigator().openLine(path, lineNumber);
          }
        },
        onCycleStatus: (task, nextStatus) => this.#applyTaskStatus(task, nextStatus),
        onTaskAction: (action) => this.#handleV2TaskAction(action),
        onSelectSession: (span) => {
          void this.#focusSessionInAgentDeck(span.sessionId).catch((error) => this.#reportError(error));
        },
      },
      resolveContext: (logicalDate, leaf) => {
        const cutoff = this.#resolveEffectiveScheduleConfig();
        return {
          logicalDate,
          bounds: {
            startMinutes: cutoff.startHour * 60,
            endMinutes: cutoff.endHour * 60,
          },
          hostContext: hostContextFor(leaf, this.app.workspace.rightSplit),
        };
      },
    }));
    this.registerView(ACTIVE_TASK_VIEW_TYPE, createActiveTaskViewFactory({
      subscribe: (listener) => this.#requireExecution().subscribe(listener),
      snapshot: () => this.#requireExecution().snapshot,
      now: () => this.#requireClock().now(),
      messages: this.#messages,
      subscribeLocale: (listener) => this.#requireMessages().subscribe(listener),
      openSource: async (target) => {
        await this.#requireNavigator().openTask(target);
      },
      copyLink: (target, label) => copyTaskMarkdownLink({
        app: this.app,
        target,
        label,
      }),
      clockOut: async () => {
        await this.#dispatchExecution({
          type: "clock-out",
          intentId: this.#intentId("active-task-clock-out"),
        }, true);
      },
      onError: (error) => this.#reportError(error),
    }));
    this.#plannerRibbon = this.addRibbonIcon(
      "shell",
      this.#requireMessages().t("planner", "ribbon.openPlanner"),
      () => {
        void openPlannerView(this.app, this.#effectiveTodayDate())
          .then(() => {
            const v2Snap = this.#currentV2Snapshot(this.#effectiveTodayDate());
            const hasV2Content = Boolean(
              v2Snap
              && v2Snap.journalModeEnabled !== false
              && (v2Snap.journal.tasks.length > 0
                || v2Snap.journal.fixedEvents.length > 0
                || v2Snap.innerTracks.length > 0),
            );
            if (this.#planSnapshot?.state === "missing" && !hasV2Content) {
              new Notice(
                this.#requireMessages().t(
                  "execution",
                  firstRunNoticeKey(this.#requirePluginData().data.settings.executionEnabled),
                ),
                8_000,
              );
            }
          })
          .catch((error) => this.#reportError(error));
      },
    );
    this.#agentDeckRibbon = this.addRibbonIcon(
      "bot",
      this.#requireMessages().t("planner", "v2.cmdOpenAgentDeck"),
      () => {
        void openAgentDeckView(this.app).catch((error) => this.#reportError(error));
      },
    );
    this.addSettingTab(new SpiralDaySettingTab({
      app: this.app,
      plugin: this,
      messages: this.#messages,
      settings: () => this.#requirePluginData().data.settings,
      update: (patch) => this.#updateSettings(patch),
      setExecutionEnabled: (enabled) => enabled
        ? this.#activateExecution(false)
        : this.#deactivateExecution(),
      onLocaleChanged: () => this.#onLocaleChanged(),
      onExecutionChanged: () => undefined,
      insertPrimaryPlan: () => this.#insertPrimaryPlan(),
      planSnapshot: () => this.#planSnapshot,
      subscribePlan: (listener) => this.#subscribePlan(listener),
      hostDailyNote: () => this.#hostDailyNote,
      v2: {
        settings: () => this.#v2Settings!.settings,
        update: async (patch) => {
          const updated = await this.#v2Settings!.update(patch);
          this.#emitV2();
          return updated;
        },
      },
      onError: (error) => this.#reportError(error),
    }));
    registerExecutionEditorMenu({
      plugin: this,
      enabled: () => this.#executionEntry?.active === true,
      titleFor: (kind) => this.#requireMessages().t(
        "execution",
        kind === "clock-in" ? "menu.clockIn" : "menu.clockOut",
      ),
      resolveAction: (editor, info) => {
        const file = info.file;
        if (!file || !this.#execution) return undefined;
        const kind = this.#execution.inspectEditorAction(
          file.path,
          editor.getValue(),
          editor.posToOffset(editor.getCursor()),
        );
        return kind ? Object.freeze({ kind }) : undefined;
      },
      dispatch: (expected, editor, info) => this.#dispatchEditorAction(expected.kind, editor, info),
      onError: (error) => this.#reportError(error),
    });
    registerV2DelegateEditorMenu({
      plugin: this,
      enabled: () => !this.#stopping,
      canDelegateLine: (editor, info) => {
        if (!info.file) return false;
        const lineText = editor.getLine(editor.getCursor().line).trim();
        return lineText.length > 0 && !/^#{1,6}\s/.test(lineText) && lineText !== "---";
      },
      titleDelegateDefault: () => this.#kanbanMessages().t("kanban", "menu.delegateDefault"),
      titleDelegateChooseModel: () => this.#kanbanMessages().t("kanban", "menu.delegateChooseModel"),
      onDelegateDefault: async (editor, info) => {
        if (!info.file) return;
        const lineNumber = editor.getCursor().line;
        const lineText = editor.getLine(lineNumber);
        const parsed = parseV2ListLine(lineText);
        const defaultProvider =
          parsed?.mention?.provider
          ?? this.#v2Settings?.settings.primaryAgents[0]
          ?? "claude";
        await this.#onTaskDroppedOnAgent(
          {
            path: info.file.path,
            lineNumber,
            title: parsed?.title ?? lineText.trim(),
            ...(parsed?.blockId ? { blockId: parsed.blockId } : {}),
          },
          defaultProvider,
          false,
        );
      },
      onDelegateChooseModel: async (editor, info) => {
        if (!info.file) return;
        const lineNumber = editor.getCursor().line;
        const lineText = editor.getLine(lineNumber);
        const parsed = parseV2ListLine(lineText);
        await this.#openDispatchModalForTask({
          path: info.file.path,
          lineNumber,
          title: parsed?.title ?? lineText.trim(),
          ...(parsed?.blockId ? { blockId: parsed.blockId } : {}),
        });
      },
      onError: (error) => this.#reportError(error),
    });
    registerV2TaskEditorMenu({
      plugin: this,
      enabled: () => !this.#stopping,
      canActOnTask: (editor, info) => {
        if (!info.file) return false;
        const lineText = editor.getLine(editor.getCursor().line).trim();
        return lineText.length > 0 && !/^#{1,6}\s/.test(lineText) && lineText !== "---";
      },
      titleSelectStatus: () => this.#requireMessages().t("planner", "v2.menuSelectStatus"),
      titleArchiveCompleted: () => this.#requireMessages().t("planner", "v2.menuArchiveCompleted"),
      onSelectStatus: async (editor, info) => {
        if (!info.file) return;
        this.#openTaskStatusMenu(editor, info.file.path);
      },
      onArchiveCompleted: () => this.#archiveCompletedAiFromToday(),
      onError: (error) => this.#reportError(error),
    });

    this.#v2Commands = new V2JournalCommandRegistry({
      plugin: this,
      titles: () => this.#v2CommandTitles(),
      organizeLayout: () => this.#organizeCurrentJournalLayout(),
      archiveCompletedAi: () => this.#archiveCompletedAiFromToday(),
      togglePomodoro: () => this.#togglePomodoroCommand(),
      confirmReviewTask: () => this.#confirmActiveReviewTask(),
      openAgentDeck: async () => {
        await openAgentDeckView(this.app);
      },
      scanAgentSessions: () => this.#scanAgentSessionsCommand(),
      togglePassiveAutoLog: () => this.#setPassiveAutoLog(!(this.#v2Settings?.settings.passiveAutoLogEnabled ?? false)),
      openWorkbench: () => this.#openSquadWorkbenchModal(),
      dispatchActiveTask: () => this.#dispatchActiveCursorTaskCommand(),
      toggleFractalKanban: () => this.#toggleActiveBlockKanbanCommand(),
      dreamingReview: () => this.#runDreamingReviewCommand(),
      memoryHealth: () => this.#runMemoryHealthCommand(),
      openDashboard: async () => {
        await openDashboardView(this.app);
      },
      copyCollaborationBrief: () => this.#copyCollaborationBriefCommand(),
      securityReplay7d: () => this.#runSecurityReplayCommand(7),
      securityReplay30d: () => this.#runSecurityReplayCommand(30),
      recomputeGuardrailCache: () => this.#recomputeGuardrailCacheCommand(),
      toggleStatusPopover: () => this.#toggleStatusPopoverCommand(),
      onError: (error) => this.#reportError(error),
    });
    this.#v2Commands.start();

    if (typeof this.app.workspace.onLayoutReady === "function") {
      this.app.workspace.onLayoutReady(() => {
        if (!this.#stopping && this.#v2Settings?.settings.agentDeckEnabled) {
          this.#agentDeckRuntime?.scheduleLazyStart(1_200, 30_000);
        }
      });
    }

    if (this.#stopping) return;
    if (this.#pluginData.data.settings.executionEnabled) {
      await this.#activateExecution(true);
    } else {
      this.app.workspace.detachLeavesOfType(ACTIVE_TASK_VIEW_TYPE);
    }
  }

  override onunload(): void {
    if (this.#stopping) return;
    this.#stopping = true;
    closeActiveStatusMenu();
    this.#plannerRibbon = undefined;
    this.#agentDeckRibbon = undefined;
    this.#clearPomodoroTimer();
    this.#clearHistoryRefreshTimer();
    this.#reviewListenersCount = 0;
    this.#activeHighlightDispose?.();
    this.#activeHighlightDispose = undefined;
    for (const unsub of this.#triPaneUnsubs.splice(0)) unsub();
    this.#triPane?.dispose();
    this.#replyWatcher?.dispose();
    this.#squadOrchestrator?.dispose();
    this.#acpDispatcher?.dispose();
    this.#guardrailEnforcer?.clearCache();
    this.#notificationService?.dispose();
    this.#notificationService = undefined;
    this.#menubarBridge?.dispose();
    this.#statusPopoverLocaleUnsub?.();
    this.#statusPopoverLocaleUnsub = undefined;
    this.#statusPopover?.destroy();
    this.#statusPopover = undefined;
    this.#kanbanStateStore?.clear();
    this.#recordViewStateStore?.clear();
    this.#v2SettingsUnsub?.();
    this.#v2SettingsUnsub = undefined;
    this.#resolvedMirrorsCache.clear();
    this.#mirrorHydratingKeys.clear();
    this.#v2HistoricalJournalCache.clear();
    this.#v2HistoricalJournalLoading.clear();
    clearJournalParseCache();
    this.#lastEditedCursorLine = undefined;
    this.#agentDeckUnsubscribe?.();
    this.#agentDeckUnsubscribe = undefined;
    this.#agentDeckRuntime?.dispose();
    this.#executionEntry?.stop();
    this.#commands?.stop();
    this.#v2Commands?.stop();
    void this.#shutdown().catch((error: unknown) => {
      console.error("Spiral Day unload", error);
    });
  }

  async #activateExecution(alreadyEnabled: boolean): Promise<boolean> {
    if (this.#executionEntry?.active) return true;
    const application = this.#execution ?? this.#suspendedExecution ?? new ExecutionApplication({
      access: this.#requireAtomicAccess(),
      pluginData: this.#requirePluginData(),
      clock: this.#requireClock(),
      workspaceIndex: this.#requireWorkspaceIndex(),
      logbook: {
        resolveLocalTime: (parts) => this.#requireLocalTimeResolver().resolve(parts),
      },
    });
    this.#suspendedExecution = undefined;
    this.#execution = application;
    try {
      if (application.snapshot.status === "starting") await application.start();
      else await application.resume();
      if (!alreadyEnabled) {
        const outcome = await application.dispatch({
          type: "enable-execution",
          intentId: this.#intentId("enable-execution"),
        });
        if (outcome.outcome !== "applied" && outcome.outcome !== "already-applied") {
          showExecutionNotice(executionOutcomeNotice(outcome, this.#requireMessages()));
          throw new ExecutionActivationRejected(outcome.code ?? "Execution activation was rejected");
        }
      }
      this.#executionUnsubscribe = application.subscribe(() => {
        this.#requestReviewRefresh();
      });
      const port = {
        now: () => this.#requireClock().now(),
        refresh: () => application.refresh(),
        subscribeExecution: (listener: (snapshot: ExecutionApplicationSnapshot) => void) => application.subscribe(listener),
        subscribePlan: (listener: (snapshot: RuntimeSnapshot<RuntimePlanProjection>) => void) => this.#subscribePlan(listener),
        dispatch: (intent: ExecutionApplicationIntent) => this.#dispatchExecution(intent, false),
        outcomeFeedback: (outcome: ExecutionCommandOutcome, context?: ExecutionOutcomeContext) => {
          const notice = executionOutcomeNotice(outcome, this.#requireMessages(), context);
          return Object.freeze({ message: notice.message, level: notice.level });
        },
        navigatePrimary: async () => {
          await this.#requireNavigator().openPrimary(this.#primaryPath());
        },
        openActiveTask: async () => {
          await openActiveTaskView(this.app);
        },
        copyTaskLink: (target: SourceTaskReference, label: string) => copyTaskMarkdownLink({
          app: this.app,
          target,
          label,
        }),
        navigateTask: async (target: SourceTaskReference, location: "main" | "sidebar") => {
          await this.#requireNavigator().openTask(target, location);
        },
        subscribeRecent: (listener: (recent: readonly ExecutionRecentTask[]) => void) => this.#subscribeRecent(listener),
        createReviewSurface: (root: HTMLElement) => this.#requireReviewPort().createSurface(root),
        insertPrimaryPlan: () => this.#insertPrimaryPlan(),
      } as const;
      this.#executionEntry = new ExecutionEntryAdapter({
        plugin: this,
        port,
        messages: this.#requireMessages(),
        onOutcome: (outcome) => showExecutionNotice(
          executionOutcomeNotice(outcome, this.#requireMessages()),
        ),
        onError: (error) => this.#reportError(error),
      });
      this.#commands = new ExecutionCommandRegistry({
        plugin: this,
        titles: () => this.#commandTitles(),
        focusCurrent: () => this.#focusCurrent(),
        clockOut: async () => {
          await this.#dispatchExecution({
            type: "clock-out",
            intentId: this.#intentId("clock-out-command"),
          }, true);
        },
        locatePrimary: async () => {
          await this.#requireNavigator().openPrimary(this.#primaryPath());
        },
        onError: (error) => this.#reportError(error),
      });
      this.#executionEntry.start();
      this.#commands.start();
      return true;
    } catch (error) {
      this.#executionEntry?.stop();
      this.#executionEntry = undefined;
      this.#commands?.stop();
      this.#commands = undefined;
      this.app.workspace.detachLeavesOfType(ACTIVE_TASK_VIEW_TYPE);
      this.#executionUnsubscribe?.();
      this.#executionUnsubscribe = undefined;
      let rolledBack = !this.#requirePluginData().data.settings.executionEnabled;
      try {
        if (!rolledBack) {
          const outcome = await application.dispatch({
            type: "disable-execution",
            intentId: this.#intentId("activation-rollback"),
          });
          rolledBack = (outcome.outcome === "applied" || outcome.outcome === "already-applied")
            && !this.#requirePluginData().data.settings.executionEnabled;
        }
      } catch (rollbackError) {
        console.error("Spiral Day activation rollback", rollbackError);
      }
      if (rolledBack) {
        application.suspend();
        this.#suspendedExecution = application;
        this.#execution = undefined;
      } else {
        this.#execution = application;
      }
      if (error instanceof ExecutionActivationRejected) console.error("Spiral Day", error);
      else this.#reportError(error);
      return false;
    }
  }

  async #deactivateExecution(): Promise<boolean> {
    const application = this.#execution;
    if (!application) return true;
    const outcome = await application.dispatch({
      type: "disable-execution",
      intentId: this.#intentId("disable-execution"),
    });
    if (outcome.outcome !== "applied" && outcome.outcome !== "already-applied") {
      showExecutionNotice(executionOutcomeNotice(outcome, this.#requireMessages()));
      return false;
    }
    this.#executionEntry?.stop();
    this.#executionEntry = undefined;
    this.#commands?.stop();
    this.#commands = undefined;
    this.app.workspace.detachLeavesOfType(ACTIVE_TASK_VIEW_TYPE);
    this.#executionUnsubscribe?.();
    this.#executionUnsubscribe = undefined;
    application.suspend();
    this.#suspendedExecution = application;
    if (this.#execution === application) this.#execution = undefined;
    return !this.#requirePluginData().data.settings.executionEnabled;
  }

  async #dispatchExecution(
    intent: ExecutionApplicationIntent,
    toast: boolean,
  ): Promise<ExecutionCommandOutcome> {
    const context = this.#clockOutContext(intent);
    const outcome = await this.#requireExecution().dispatch(intent);
    if (toast) {
      showExecutionNotice(executionOutcomeNotice(outcome, this.#requireMessages(), context));
    }
    if ((outcome.outcome === "applied" || outcome.outcome === "already-applied")
      && intent.type === "clock-in"
      && this.#requirePluginData().data.settings.keepTimingFirst
      && this.#requireExecution().snapshot.focused) {
      try {
        await openActiveTaskView(this.app);
      } catch {
        new Notice(this.#requireMessages().t("execution", "error.sidebarAfterStart"), 5_000);
      }
    }
    this.#requestReviewRefresh();
    return outcome;
  }

  #clockOutContext(intent: ExecutionApplicationIntent): ExecutionOutcomeContext | undefined {
    if (intent.type !== "clock-out") return undefined;
    return executionClockOutContext(this.#execution?.snapshot.focused, this.#requireClock().now());
  }

  async #focusCurrent(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file) {
      new Notice(this.#requireMessages().t("execution", "error.focusTodo"), 5_000);
      return;
    }
    const action = await this.#requireExecution().resolveEditorAction(
      view.file.path,
      view.editor.getValue(),
      view.editor.posToOffset(view.editor.getCursor()),
    );
    if (!action) {
      new Notice(this.#requireMessages().t("execution", "error.taskOwner"), 5_000);
      return;
    }
    await this.#dispatchExecution({
      type: "clock-in",
      intentId: this.#intentId("focus-current"),
      target: action.target,
    }, true);
  }

  async #dispatchEditorAction(
    expected: "clock-in" | "clock-out",
    editor: Editor,
    info: MarkdownFileInfo,
  ): Promise<void> {
    const file = info.file;
    if (!file) return;
    const action = await this.#requireExecution().resolveEditorAction(
      file.path,
      editor.getValue(),
      editor.posToOffset(editor.getCursor()),
    );
    if (!action || action.kind !== expected) {
      new Notice(this.#requireMessages().t("execution", "error.taskOwner"), 5_000);
      return;
    }
    await this.#dispatchExecution(action.kind === "clock-out"
      ? { type: "clock-out", intentId: this.#intentId("editor-clock-out") }
      : { type: "clock-in", intentId: this.#intentId("editor-clock-in"), target: action.target }, true);
  }

  async #dispatchPlannerProgress(intent: PlannerProgressIntent): Promise<void> {
    const snapshot = this.#planSnapshot;
    if (!this.#execution) {
      new Notice(this.#requireMessages().t("execution", "error.executionInactive"), 5_000);
      return;
    }
    if (snapshot?.state !== "confirmed") {
      new Notice(this.#requireMessages().t("execution", "error.unconfirmed"), 5_000);
      return;
    }
    const item = snapshot.projection.items.find((candidate) =>
      candidate.source.path === intent.target.path
      && candidate.sourceOrder === intent.target.sourceOrder
      && candidate.source.blockId === intent.target.blockId);
    if (!item) {
      new Notice(this.#requireMessages().t("execution", "error.taskOwner"), 5_000);
      return;
    }
    await this.#dispatchExecution({
      type: "advance-or-reopen-progress",
      intentId: intent.intentId,
      target: {
        path: item.source.path,
        ownerId: item.source.blockId,
        sourceOrder: item.sourceOrder,
        sourceFingerprint: snapshot.projection.sourceFingerprint,
      },
    }, true);
  }

  async #updateSettings(patch: Partial<PluginSettings>): Promise<void> {
    await this.#requireProjectionRuntime().updateSettings(patch);
    if (patch.language) this.#requireMessages().setLocale(patch.language);
    if (patch.chartStartHour !== undefined || patch.chartEndHour !== undefined) {
      this.#refreshOpenPlannerContexts();
    }
    await this.#execution?.refresh();
    this.#requestReviewRefresh();
  }

  #onLocaleChanged(): void {
    this.#executionEntry?.setLocale();
    this.#syncHostChrome();
    this.#refreshOpenEditorWidgets();
    for (const viewType of [PLANNER_VIEW_TYPE, AGENT_DECK_VIEW_TYPE, DASHBOARD_VIEW_TYPE] as const) {
      for (const leaf of this.app.workspace.getLeavesOfType(viewType)) {
        (leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
      }
    }
    this.#emitV2();
  }

  #refreshOpenEditorWidgets(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      const cmView = (view.editor as unknown as { cm?: { dispatch(tr: unknown): void } } | undefined)?.cm;
      if (!cmView) continue;
      try {
        cmView.dispatch({
          effects: [
            refreshJournalWidgetsEffect.of(undefined),
            refreshInlineWidgetsEffect.of(undefined),
            refreshFractalKanbanEffect.of(undefined),
            refreshRecordViewsEffect.of(undefined),
          ],
        });
      } catch {
        // ignore if CM6 view is mid-update
      }
    }
  }

  #commandTitles(): {
    readonly focusCurrent: string;
    readonly clockOut: string;
    readonly locatePrimary: string;
  } {
    const messages = this.#requireMessages();
    return {
      focusCurrent: messages.t("execution", "command.focusCurrent"),
      clockOut: messages.t("execution", "command.clockOut"),
      locatePrimary: messages.t("execution", "command.locatePrimary"),
    };
  }

  #syncHostChrome(): void {
    const title = this.#requireMessages().t("planner", "ribbon.openPlanner");
    this.#plannerRibbon?.setAttribute("aria-label", title);
    this.#plannerRibbon?.setAttribute("title", title);
    const deckTitle = this.#requireMessages().t("planner", "v2.cmdOpenAgentDeck");
    this.#agentDeckRibbon?.setAttribute("aria-label", deckTitle);
    this.#agentDeckRibbon?.setAttribute("title", deckTitle);
    this.#commands?.refresh();
    this.#v2Commands?.refresh();
  }

  #hasPlanConsumer(): boolean {
    return (
      this.#planListeners.size > 0
      || this.#v2Listeners.size > 0
      || this.#reviewListenersCount > 0
      || this.#recentListeners.size > 0
    );
  }

  #hasReviewConsumer(): boolean {
    return this.#reviewListenersCount > 0 || this.#recentListeners.size > 0;
  }

  #syncPlanConnectionVisibility(): void {
    if (this.#stopping) return;
    this.#planConnection?.setVisible(this.#hasPlanConsumer());
  }

  #connectTodayPlan(): void {
    this.#planConnection = this.#requireProjectionRuntime().connect(
      { logicalDate: this.#effectiveTodayDate() },
      (snapshot) => {
        this.#planSnapshot = snapshot;
        const today = this.#effectiveTodayDate();
        if (!sameDate(snapshot.revision.logicalDate, today)) {
          queueMicrotask(() => {
            if (this.#stopping) return;
            const current = this.#planSnapshot;
            const currentToday = this.#effectiveTodayDate();
            if (current && !sameDate(current.revision.logicalDate, currentToday)) {
              this.#planConnection?.setContext({ logicalDate: currentToday });
            }
          });
          return;
        }
        for (const listener of [...this.#planListeners]) listener(snapshot);
        if (this.#v2Listeners.size > 0) void this.#refreshV2Journal();
        if (this.#hasReviewConsumer()) this.#requestReviewRefresh();
      },
      this.#hasPlanConsumer(),
    );
  }

  #subscribePlan(listener: (snapshot: RuntimeSnapshot<RuntimePlanProjection>) => void): Unsubscribe {
    this.#planListeners.add(listener);
    this.#syncPlanConnectionVisibility();
    const snapshot = this.#planSnapshot;
    if (snapshot && sameDate(snapshot.revision.logicalDate, this.#effectiveTodayDate())) {
      listener(snapshot);
    }
    return () => {
      this.#planListeners.delete(listener);
      this.#syncPlanConnectionVisibility();
    };
  }

  #subscribeRecent(listener: (recent: readonly ExecutionRecentTask[]) => void): Unsubscribe {
    this.#recentListeners.add(listener);
    this.#syncPlanConnectionVisibility();
    listener(this.#recentExecutionTasks());
    if (this.#historyIndex?.snapshot.state !== "current") {
      this.#requestReviewRefresh();
    }
    return () => {
      this.#recentListeners.delete(listener);
      this.#syncPlanConnectionVisibility();
    };
  }

  #clearHistoryRefreshTimer(): void {
    this.#historyRefreshQueued = false;
    if (this.#historyRefreshTimer !== undefined) {
      clearTimeout(this.#historyRefreshTimer);
      this.#historyRefreshTimer = undefined;
    }
  }

  #onHistorySnapshot(snapshot: HistoryIndexSnapshot): void {
    if (snapshot.state === "current") {
      const recent = this.#recentExecutionTasks();
      for (const listener of [...this.#recentListeners]) listener(recent);
      return;
    }
    if (snapshot.state !== "dirty" || this.#historyRefreshQueued || !this.#hasReviewConsumer()) return;
    this.#historyRefreshQueued = true;
    this.#historyRefreshTimer = setTimeout(() => {
      this.#historyRefreshTimer = undefined;
      this.#historyRefreshQueued = false;
      if (!this.#stopping && this.#hasReviewConsumer() && this.#historyIndex?.snapshot.state === "dirty") {
        this.#requestReviewRefresh();
      }
    }, 600);
  }

  #requestReviewRefresh(): void {
    if (this.#stopping || !this.#hasReviewConsumer()) return;
    void this.#refreshReview().catch((error: unknown) => {
      console.error("Spiral Day Review refresh", error);
    });
  }

  #recentExecutionTasks(): readonly ExecutionRecentTask[] {
    const history = this.#historyIndex?.snapshot;
    const pluginData = this.#pluginData;
    const clock = this.#clock;
    if (history?.state !== "current" || !pluginData || !clock) return Object.freeze([]);
    const collidingOwners = new Set(history.diagnostics
      .filter((diagnostic) => diagnostic.code === "duplicate-owner-id" && diagnostic.ownerId)
      .map((diagnostic) => diagnostic.ownerId!));
    const tasksByOwner = new Map(history.tasks
      .filter((task) => task.kind === "flexible-task"
        && task.status === "open"
        && task.ownerId
        && !collidingOwners.has(task.ownerId))
      .map((task) => [task.ownerId!, task]));
    const facts = [...tasksByOwner.values()].flatMap((task) => task.clocks.flatMap((entry) =>
      entry.state === "closed"
        ? [{ ownerId: task.ownerId!, endEpochMs: entry.endEpochMilliseconds, ownerState: "todo" as const }]
        : []));
    const projected = projectRecentTasks(
      facts,
      clock.now(),
      pluginData.data.settings.recentRetentionMinutes,
      this.#execution?.snapshot.focused?.ownerId,
    );
    return Object.freeze(projected.flatMap((entry) => {
      const task = tasksByOwner.get(entry.ownerId);
      const latest = task?.clocks.find((clockEntry) =>
        clockEntry.state === "closed" && clockEntry.endEpochMilliseconds === entry.latestEndEpochMs);
      if (!task || !latest || latest.state !== "closed") return [];
      return [Object.freeze({
        key: task.key,
        ownerId: entry.ownerId,
        path: task.path,
        sourceOrder: task.sourceOrder,
        label: task.label,
        actualMinutes: Math.max(0, Math.floor(
          (latest.endEpochMilliseconds - latest.startEpochMilliseconds) / 60_000,
        )),
      })];
    }));
  }

  async #refreshReview(): Promise<void> {
    const coordinator = this.#reviewCoordinator;
    const snapshot = this.#planSnapshot;
    const clock = this.#clock;
    const pluginData = this.#pluginData;
    if (!coordinator || !clock || !pluginData) return;
    const sample = clock.sample();
    const timeZone = sample.timeZone;
    const logicalDate = this.#reviewDate ?? this.#effectiveTodayDate();
    const changedTimeZone = this.#configureLocalTimeResolver(timeZone);
    if (changedTimeZone && this.#execution) await this.#execution.refresh();
    const localTimeResolver = this.#requireLocalTimeResolver();
    const day = calendarDayBounds(logicalDate, timeZone, (date, zone) => {
      const resolved = resolveLocalMinuteEpoch(date, 0, zone);
      if (resolved === undefined) throw new RangeError("Local midnight is unavailable");
      return resolved;
    });
    const toInterval = (start: number, end: number): EpochInterval | undefined => {
      const startEpochMilliseconds = resolveLocalMinuteEpoch(logicalDate, start, timeZone);
      const endEpochMilliseconds = resolveLocalMinuteEpoch(logicalDate, end, timeZone);
      return startEpochMilliseconds !== undefined
        && endEpochMilliseconds !== undefined
        && endEpochMilliseconds > startEpochMilliseconds
        ? Object.freeze({ startEpochMilliseconds, endEpochMilliseconds })
        : undefined;
    };
    const schedule = snapshot?.state === "confirmed"
      && sameDate(snapshot.projection.displayedDate, logicalDate)
      ? snapshot.projection.schedule : undefined;
    const scheduledIntervals = Object.freeze([
      ...(schedule?.fixedEvents ?? []),
      ...(schedule?.plannedSlots ?? []),
    ].flatMap((entry) => {
      const interval = toInterval(entry.startMinutes, entry.endMinutes);
      return interval ? [interval] : [];
    }));
    const focused = this.#execution?.snapshot.focused;
    const confirmedExecutionClocks: readonly ReviewClock[] = focused
      ? [Object.freeze({
          state: "running" as const,
          ownerId: focused.ownerId,
          startEpochMilliseconds: focused.clock.startEpochMs,
          ...(focused.clock.clockId ? { clockId: focused.clock.clockId } : {}),
        })]
      : [];
    const hourBoundariesEpochMilliseconds = Object.freeze(Array.from({ length: 23 }, (_, index) =>
      resolveLocalMinuteEpoch(logicalDate, (index + 1) * 60, timeZone))
      .filter((value): value is number => value !== undefined));
    await coordinator.refresh({
      logicalDate,
      configuration: {
        folder: pluginData.data.settings.dailyNoteFolder,
        format: pluginData.data.settings.dailyNoteFormat,
      },
      grammarSettings: {
        defaultDurationMinutes: pluginData.data.settings.defaultDurationMinutes,
        urgentTrigger: pluginData.data.settings.urgentTrigger,
      },
      clockParsing: { resolveLocalTime: localTimeResolver.resolve },
      clockParsingKey: `iana:${localTimeResolver.timeZone}`,
      day,
      nowEpochMilliseconds: sample.wallEpochMs,
      resolveMinuteEpoch: resolveLocalMinuteEpoch,
      confirmedExecutionClocks,
      scheduledIntervals,
      hourBoundariesEpochMilliseconds,
    });
  }

  async #locateTask(target: SourceTaskReference): Promise<SourceLocationResult> {
    if (!target.ownerId) return Object.freeze({ kind: "unavailable", code: "no-block-id" });
    const index = this.#requireWorkspaceIndex();
    if (index.dirty) await index.rebuild();
    const identity = index.safetyIdentity(target.ownerId);
    if (identity.kind === "unique") {
      return Object.freeze({ kind: "available", path: identity.location.path, line: identity.location.line });
    }
    return Object.freeze({
      kind: "unavailable",
      code: identity.kind === "collision"
        ? "identity-collision"
        : identity.kind === "missing"
          ? "source-task-missing"
          : identity.reason,
    });
  }

  async #insertPrimaryPlan(): Promise<void> {
    const pluginData = this.#pluginData;
    const clock = this.#clock;
    const messages = this.#messages;
    if (!pluginData || !clock || !messages) return;
    try {
      await pluginData.persistSeededIfNeeded();
    } catch (error) {
      console.error("Spiral Day", error);
    }
    try {
      const outcome = await insertPrimaryPlan({
        app: this.app,
        locale: () => messages.locale,
        today: () => this.#effectiveTodayDate(),
        configuration: () => ({
          folder: pluginData.data.settings.dailyNoteFolder,
          format: pluginData.data.settings.dailyNoteFormat,
        }),
        editorForPath: (path) => this.#editorForPath?.(path),
      });
      new Notice(messages.t("planner", insertPrimaryPlanNoticeKey(outcome)), 6_000);
    } catch (error) {
      console.error("Spiral Day", error);
      new Notice(messages.t("planner", "status.missingInsertFailed"), 6_000);
    }
  }

  #primaryPath(): string | null {
    return locatePrimaryPath(
      this.#planSnapshot?.state === "confirmed" ? this.#planSnapshot.projection.sourcePath : undefined,
      this.#resolvedTodayPath(),
    );
  }

  #resolvedTodayPath(): string | null {
    const clock = this.#clock;
    const pluginData = this.#pluginData;
    if (!clock || !pluginData) return null;
    const resolved = resolveDailyNotePath(this.#effectiveTodayDate(), {
      folder: pluginData.data.settings.dailyNoteFolder,
      format: pluginData.data.settings.dailyNoteFormat,
    });
    return resolved.ok ? resolved.path : null;
  }

  #navigationMessage(code: string): string {
    return this.#requireMessages().t("execution", primaryNavigationMessageKey(code));
  }

  #intentId(prefix: string): string {
    this.#intentSequence += 1;
    return `${prefix}-${this.#requireClock().now()}-${this.#intentSequence}`;
  }

  #reportError(error: unknown): void {
    console.error("Spiral Day", error);
    new Notice(this.#messages?.t("execution", "error.generic") ?? "Spiral Day could not complete that action.", 5_000);
  }

  #v2CommandTitles(): {
    readonly organizeLayout: string;
    readonly archiveCompletedAi: string;
    readonly togglePomodoro: string;
    readonly confirmReviewTask: string;
    readonly openAgentDeck: string;
    readonly scanAgentSessions: string;
    readonly togglePassiveAutoLog: string;
    readonly openWorkbench: string;
    readonly dispatchActiveTask: string;
    readonly toggleFractalKanban: string;
    readonly dreamingReview: string;
    readonly memoryHealth: string;
    readonly openDashboard: string;
    readonly copyCollaborationBrief: string;
    readonly securityReplay7d: string;
    readonly securityReplay30d: string;
    readonly recomputeGuardrailCache: string;
    readonly toggleStatusPopover: string;
  } {
    const messages = this.#requireMessages();
    return {
      organizeLayout: messages.t("planner", "v2.cmdOrganizeLayout"),
      archiveCompletedAi: messages.t("planner", "v2.cmdArchiveCompletedAi"),
      togglePomodoro: messages.t("planner", "v2.cmdTogglePomodoro"),
      confirmReviewTask: messages.t("planner", "v2.cmdConfirmReviewTask"),
      openAgentDeck: messages.t("planner", "v2.cmdOpenAgentDeck"),
      scanAgentSessions: messages.t("planner", "v2.cmdScanAgentSessions"),
      togglePassiveAutoLog: messages.t("planner", "v2.cmdTogglePassiveAutoLog"),
      openWorkbench: messages.t("planner", "v2.cmdOpenWorkbench"),
      dispatchActiveTask: messages.t("planner", "v2.cmdDispatchActiveTask"),
      toggleFractalKanban: messages.t("planner", "v2.cmdToggleFractalKanban"),
      dreamingReview: messages.t("planner", "v2.cmdDreamingReview"),
      memoryHealth: messages.t("planner", "v2.cmdMemoryHealth"),
      openDashboard: messages.t("planner", "v2.cmdOpenDashboard"),
      copyCollaborationBrief: messages.t("planner", "v2.cmdCopyCollaborationBrief"),
      securityReplay7d: messages.t("planner", "v2.cmdSecurityReplay7d"),
      securityReplay30d: messages.t("planner", "v2.cmdSecurityReplay30d"),
      recomputeGuardrailCache: messages.t("planner", "v2.cmdRecomputeGuardrailCache"),
      toggleStatusPopover: messages.t("planner", "v2.cmdToggleStatusPopover"),
    };
  }

  #subscribeV2(listener: () => void): () => void {
    this.#v2Listeners.add(listener);
    this.#syncPlanConnectionVisibility();
    void this.#refreshV2Journal();
    return () => {
      this.#v2Listeners.delete(listener);
      this.#syncPlanConnectionVisibility();
      if (this.#v2Listeners.size === 0) {
        this.#resolvedMirrorsCache.clear();
        this.#mirrorHydratingKeys.clear();
      }
    };
  }

  #emitV2(): void {
    if (this.#stopping) return;
    for (const listener of [...this.#v2Listeners]) listener();
  }

  #kanbanMessages(): KanbanMessages {
    return createMessages({
      locale: this.#requireMessages().locale,
      namespaces: { kanban: kanbanNamespace },
    }) as unknown as KanbanMessages;
  }

  #insightsMessages(): InsightsMessages {
    return createMessages({
      locale: this.#requireMessages().locale,
      namespaces: { insights: insightsNamespace },
    }) as unknown as InsightsMessages;
  }

  #agentDeckMessages(): AgentDeckMessages {
    return createMessages({
      locale: this.#requireMessages().locale,
      namespaces: { agentDeck: agentDeckNamespace },
    }) as unknown as AgentDeckMessages;
  }

  #resolveEffectiveScheduleConfig(): DayCutoffConfig {
    const baseSettings = this.#pluginData?.data.settings;
    const baseStart = baseSettings?.chartStartHour ?? 5;
    const baseEnd = baseSettings?.chartEndHour ?? 21;
    const v2 = this.#v2Settings?.settings;
    if (!v2) {
      return Object.freeze({ preset: "custom", startHour: baseStart, endHour: baseEnd, cutoffHour: 0 });
    }
    return resolveDayCutoffConfig(v2.schedulePreset, {
      startHour: Number.isFinite(v2.customStartHour) ? v2.customStartHour : baseStart,
      endHour: Number.isFinite(v2.customEndHour) ? v2.customEndHour : baseEnd,
      cutoffHour: v2.dayCutoffHour,
    });
  }

  #effectiveTodayDate(): LogicalDate {
    const clock = this.#requireClock();
    const parts = zonedTimeParts(clock.now(), clock.timeZone());
    const raw: LogicalDate = Object.freeze({ year: parts.year, month: parts.month, day: parts.day });
    const v2 = this.#v2Settings?.settings;
    if (!v2 || !v2.journalModeEnabled) return raw;
    const cutoff = this.#resolveEffectiveScheduleConfig();
    return resolveEffectiveLogicalDate(raw, parts.hour, cutoff.cutoffHour);
  }

  #refreshOpenPlannerContexts(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(PLANNER_VIEW_TYPE)) {
      const view = leaf.view as { onResize?: () => void } | undefined;
      view?.onResize?.();
    }
  }

  #onV2SettingsChanged(next: V2Settings): void {
    if (this.#lastAgentDeckEnabled !== next.agentDeckEnabled) {
      this.#lastAgentDeckEnabled = next.agentDeckEnabled;
      if (next.agentDeckEnabled) {
        this.#agentDeckRuntime?.scheduleLazyStart(200, 30_000);
      } else {
        this.#agentDeckRuntime?.stopPolling();
      }
    }
    if (this.#lastMenuBarBridgeEnabled !== next.menuBarBridgeEnabled) {
      this.#lastMenuBarBridgeEnabled = next.menuBarBridgeEnabled;
      if (next.menuBarBridgeEnabled) {
        this.#menubarBridge?.start();
        void this.#menubarBridge?.flushNow(undefined, { force: true }).catch(() => undefined);
      } else {
        this.#menubarBridge?.stop();
      }
    }
    if (this.#clock) {
      this.#planConnection?.setContext({ logicalDate: this.#effectiveTodayDate() });
    }
    this.#refreshOpenPlannerContexts();
    this.#emitV2();
  }

  #rerenderOpenAgentDeckLeaves(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(AGENT_DECK_VIEW_TYPE)) {
      if (leaf.view instanceof AgentDeckItemView) {
        leaf.view.rerender();
      }
    }
  }

  #openPluginSettingsTab(): void {
    const settingApi = (
      this.app as unknown as {
        readonly setting?: {
          open?(): void;
          openTabById?(id: string): void;
        };
      }
    ).setting;
    settingApi?.open?.();
    settingApi?.openTabById?.(this.manifest.id);
  }

  async #focusSessionInAgentDeck(sessionId: string): Promise<void> {
    const leaf = await openAgentDeckView(this.app);
    if (leaf?.view instanceof AgentDeckItemView) {
      leaf.view.focusSession(sessionId);
    }
  }

  /**
   * Human work blocks for the Agent Deck `人类 / Human` swimlane: completed Pomodoro arcs plus
   * non-AI `DOING`/`DONE` timing ranges and `- ⏱` timing children in today's daily note.
   */
  #collectTodayHumanBlocks(): readonly SwimlaneHumanBlock[] {
    const blocks: SwimlaneHumanBlock[] = [];
    const cutoff = this.#resolveEffectiveScheduleConfig();
    const span = (startMinutes: number, endMinutes: number) =>
      resolveHumanBlockSpan(startMinutes, endMinutes, cutoff);

    for (const arc of this.#pomodoroState.completedArcs) {
      const resolved = span(arc.startMinutes, arc.endMinutes);
      if (!resolved) continue;
      const { start, end } = resolved;
      blocks.push(Object.freeze({
        id: `pomo-${arc.id}`,
        ...(arc.boundTaskTitle ? { title: arc.boundTaskTitle } : {}),
        startMinutes: start,
        endMinutes: end,
        ...(arc.boundTaskId ? { blockId: arc.boundTaskId } : {}),
      }));
    }

    const visit = (tasks: readonly JournalTaskNode[]): void => {
      for (const task of tasks) {
        const isHuman = !task.isAiLinked
          && task.sessionLinks.length === 0
          && task.rounds.length === 0
          && (task.conclusions?.length ?? 0) === 0
          && task.questions.length === 0
          && task.answers.length === 0;
        if (isHuman && task.timeRange && (task.status === "DOING" || task.status === "DONE")) {
          const resolved = span(task.timeRange.startMinutes, task.timeRange.endMinutes);
          if (resolved) {
            blocks.push(Object.freeze({
              id: `human-${task.id}`,
              title: task.title,
              startMinutes: resolved.start,
              endMinutes: resolved.end,
              sourcePath: task.path,
              lineNumber: task.lineNumber,
            }));
          }
        }
        if (isHuman) {
          for (const timing of task.timingBlocks) {
            if (timing.sessionLink !== undefined || timing.subagentId !== undefined) continue;
            const resolved = span(timing.startMinutes, timing.endMinutes);
            if (!resolved) continue;
            blocks.push(Object.freeze({
              id: `human-timing-${task.id}-${timing.lineNumber}`,
              title: task.title,
              startMinutes: resolved.start,
              endMinutes: resolved.end,
              sourcePath: task.path,
              lineNumber: timing.lineNumber,
            }));
          }
        }
        if (task.children.length > 0) visit(task.children);
      }
    };
    // Only today's daily note feeds the human lane; browsing a past date must not leak blocks.
    const primaryPath = this.#primaryPath();
    const todayDoc = this.#v2JournalDoc
      && (primaryPath === undefined || this.#v2JournalDoc.path === primaryPath)
      ? this.#v2JournalDoc
      : undefined;
    if (todayDoc) visit(todayDoc.tasks);
    return Object.freeze(blocks);
  }

  #processNotificationSnapshot(sessions: readonly DeduplicatedSession[]): void {
    if (this.#stopping) return;
    // Lazy: the service is only constructed once a real post-scan snapshot arrives, so
    // onload()/onunload() keep zero side effects across the 10x lifecycle gate.
    this.#notificationService ??= new NotificationService({
      getSettings: () => ({
        notifyOnWaiting: this.#v2Settings?.settings.notifyOnWaiting ?? true,
        notifyOnReview: this.#v2Settings?.settings.notifyOnReview ?? true,
        notifyOnHitLimit: this.#v2Settings?.settings.notifyOnWaiting ?? true,
      }),
      onJump: (target) => {
        void this.#jumpToNotificationTarget(target).catch((error) => this.#reportError(error));
      },
      getLocale: () => this.#requireMessages().locale,
      now: () => this.#requireClock().now(),
    });
    this.#notificationService.notifySnapshot(this.#notificationSessionViews(sessions));
  }

  #notificationSessionViews(
    sessions: readonly DeduplicatedSession[],
  ): readonly NotificationSessionView[] {
    return sessions.map((session) => {
      const latestRound = session.rounds[session.rounds.length - 1];
      return Object.freeze({
        sessionId: session.sessionId,
        provider: session.provider,
        title: session.title,
        status: session.status,
        lastActiveAtEpochMs: session.lastActiveAtEpochMs,
        ...(session.progress ? { progress: session.progress } : {}),
        ...(session.boundNotePath ? { boundNotePath: session.boundNotePath } : {}),
        ...(latestRound?.conclusion ? { latestConclusion: latestRound.conclusion } : {}),
      });
    });
  }

  async #jumpToNotificationTarget(target: NotificationJumpTarget): Promise<void> {
    const session = this.#agentDeckRuntime?.snapshot.allSessions.find(
      (candidate) => candidate.sessionId === target.sessionId,
    );
    const notePath = target.filePath
      ?? session?.boundNotePath
      ?? (session?.boundBlockId ? this.#primaryPath() ?? undefined : undefined);
    if (notePath) {
      const line = target.line
        ?? await this.#resolveBlockLineNumber(notePath, session?.boundBlockId);
      if (this.#triPane) await this.#triPane.navigateToJournalLine(notePath, line);
      else await this.#requireNavigator().openLine(notePath, line);
      return;
    }
    await this.#focusSessionInAgentDeck(target.sessionId);
  }

  async #handleSessionLinkClick(sessionId: string): Promise<void> {
    const action = this.#v2Settings?.settings.sessionLinkClickAction ?? "deck";
    if (action === "terminal-resume") {
      await this.#copySessionResumeCommand(sessionId);
      return;
    }
    if (action === "ask") {
      this.#askSessionLinkAction(sessionId);
      return;
    }
    await this.#focusSessionInAgentDeck(sessionId);
  }

  async #copySessionResumeCommand(sessionId: string): Promise<void> {
    const session = this.#agentDeckRuntime?.snapshot.allSessions.find(
      (candidate) => candidate.sessionId === sessionId,
    );
    const provider = session?.provider ?? "claude";
    const customAcp = this.#v2Settings?.settings.customAcpProviders.find(
      (candidate) => candidate.id === provider,
    );
    const invocation = buildAgentResumeOnlyInvocation(
      provider,
      sessionId,
      session?.workspacePath,
      customAcp,
    );
    const command = [
      invocation.command,
      ...invocation.args.map(posixShellQuote),
    ].join(" ");
    const notice = this.#agentDeckMessages().t("agentDeck", "session.resumeCommandCopied", {
      command,
    });
    await this.#copyTextToClipboard(command, notice);
  }

  #askSessionLinkAction(sessionId: string): void {
    const messages = this.#agentDeckMessages();
    const menu = new Menu();
    menu.addItem((item) => item
      .setTitle(messages.t("agentDeck", "session.openInDeck"))
      .setIcon("layout-grid")
      .onClick(() => {
        void this.#focusSessionInAgentDeck(sessionId).catch((error) => this.#reportError(error));
      }));
    menu.addItem((item) => item
      .setTitle(messages.t("agentDeck", "session.resumeInTerminal"))
      .setIcon("terminal")
      .onClick(() => {
        void this.#copySessionResumeCommand(sessionId).catch((error) => this.#reportError(error));
      }));
    const viewport = globalThis as unknown as { innerWidth?: number; innerHeight?: number };
    menu.showAtPosition({
      x: Math.round((viewport.innerWidth ?? 960) / 2),
      y: Math.round((viewport.innerHeight ?? 640) / 3),
    });
  }

  async #selectTaskStatusAtLine(
    path: string | undefined,
    lineNumber: number,
    nextStatus: V2TaskStatus,
  ): Promise<void> {
    if (!path || !this.#v2Queue || !this.#v2TextPort) return;
    const content = await this.#v2TextPort.read(path);
    if (content === undefined) return;
    const lineText = content.split(/\r?\n/)[lineNumber];
    if (lineText === undefined) return;
    await this.#applyStatusToLine(path, lineNumber, lineText, nextStatus);
  }

  async #applyStatusToLine(
    path: string,
    lineNumber: number,
    lineText: string,
    nextStatus: V2TaskStatus,
  ): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const parsed = parseV2ListLine(lineText);
    const outcome = await updateTaskStatus(
      this.#v2Queue,
      this.#v2TextPort,
      path,
      {
        ...(parsed?.blockId ? { blockId: parsed.blockId } : {}),
        lineNumber,
        expectedLineText: lineText,
      },
      nextStatus,
    );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    this.#triPane?.notifyJournalMutated(path, lineNumber);
    await this.#refreshV2Journal();
  }

  #openTaskStatusMenu(editor: Editor, path: string): void {
    const lineNumber = editor.getCursor().line;
    const lineText = editor.getLine(lineNumber);
    const menu = new Menu();
    for (const status of HUMAN_SETTABLE_STATUSES) {
      menu.addItem((item) => item
        .setTitle(`${V2_STATUS_META[status].icon} ${status}`)
        .setIcon("circle-dot")
        .onClick(() => {
          void this.#applyStatusToLine(path, lineNumber, lineText, status)
            .catch((error) => this.#reportError(error));
        }));
    }
    const viewport = globalThis as unknown as { innerWidth?: number; innerHeight?: number };
    menu.showAtPosition({
      x: Math.round((viewport.innerWidth ?? 960) / 2),
      y: Math.round((viewport.innerHeight ?? 640) / 3),
    });
  }

  async #navigatePlannerDate(target: -1 | 1 | "today", current: LogicalDate): Promise<void> {
    let date: LogicalDate;
    if (target === "today") {
      date = this.#effectiveTodayDate();
    } else {
      const stepped = new Date(Date.UTC(current.year, current.month - 1, current.day));
      stepped.setUTCDate(stepped.getUTCDate() + target);
      date = Object.freeze({
        year: stepped.getUTCFullYear(),
        month: stepped.getUTCMonth() + 1,
        day: stepped.getUTCDate(),
      });
    }
    await this.#openPlannerForDateKey(
      `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`,
    );
  }

  #mirrorNotePathResolver(): { resolvePath(targetNote: string): string } {
    return {
      resolvePath: (targetNote: string) => {
        const cleaned = targetNote.trim();
        const candidatePaths = cleaned.toLowerCase().endsWith(".md")
          ? [cleaned]
          : [`${cleaned}.md`, cleaned];
        for (const candidate of candidatePaths) {
          const abstract = this.app.vault.getAbstractFileByPath(candidate);
          if (abstract instanceof TFile) return abstract.path;
        }
        const match = this.app.vault
          .getMarkdownFiles()
          .find(
            (f) =>
              f.basename.toLowerCase() === cleaned.toLowerCase()
              || f.path.toLowerCase().endsWith(`/${cleaned.toLowerCase()}.md`),
          );
        return match?.path ?? (cleaned.toLowerCase().endsWith(".md") ? cleaned : `${cleaned}.md`);
      },
    };
  }

  #getResolvedMirrorsSync(parentNode: JournalTaskNode): readonly ResolvedMirrorCard[] {
    if (parentNode.mirrorRefs.length === 0) return Object.freeze([]);
    const cacheKey = `${parentNode.path}::${parentNode.blockId ?? parentNode.lineNumber}::${parentNode.mirrorRefs.map((r) => `${r.targetNote}#${r.targetBlockId}`).join("|")}`;
    const cached = this.#resolvedMirrorsCache.get(cacheKey);
    if (cached) return cached;
    if (!this.#mirrorHydratingKeys.has(cacheKey) && this.#v2TextPort) {
      this.#mirrorHydratingKeys.add(cacheKey);
      const port = this.#v2TextPort;
      const resolver = this.#mirrorNotePathResolver();
      void Promise.all(parentNode.mirrorRefs.map((ref) => resolveMirrorCard(port, ref, resolver)))
        .then((resolved) => {
          this.#mirrorHydratingKeys.delete(cacheKey);
          if (this.#stopping) return;
          this.#resolvedMirrorsCache.set(cacheKey, Object.freeze(resolved));
          for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
            const view = leaf.view;
            if (!(view instanceof MarkdownView) || view.file?.path !== parentNode.path) continue;
            const cmView = (view.editor as unknown as { cm?: { dispatch(tr: unknown): void } } | undefined)?.cm;
            if (!cmView) continue;
            try {
              cmView.dispatch({ effects: refreshFractalKanbanEffect.of(undefined) });
            } catch {
              // ignore if CM6 view is mid-update
            }
          }
        })
        .catch(() => {
          this.#mirrorHydratingKeys.delete(cacheKey);
        });
    }
    return Object.freeze([]);
  }

  async #exportRecordView(
    format: RecordExportFormat,
    content: string,
    task: JournalTaskNode,
  ): Promise<void> {
    const messages = this.#kanbanMessages();
    const safeSlug = task.title
      .replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "records";

    if (format === "pdf-print-html") {
      const exportPath = `Agent Deck/导出/${safeSlug}.print.html`;
      if (this.#v2Queue && this.#v2TextPort) {
        const port = this.#v2TextPort;
        await this.#v2Queue.enqueue(exportPath, async () => {
          const existing = await port.read(exportPath);
          if (existing === undefined && port.create) {
            await port.create(exportPath, content);
          } else if (existing !== undefined) {
            await port.write(exportPath, existing, content);
          }
        });
      }
      // Best-effort copy of the vault-relative path; NEVER invoke synchronous `window.print()`,
      // which spawns a blocking native OS print sheet on macOS Electron.
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(exportPath);
        }
      } catch {
        // Non-fatal in headless or locked-clipboard environments.
      }
      new Notice(
        messages.t("kanban", "records.pdfSavedNotice", { path: exportPath }),
        6_000,
      );
      return;
    }

    if (format === "html" && this.#v2Queue && this.#v2TextPort) {
      const exportPath = `Agent Deck/导出/${safeSlug}.html`;
      const port = this.#v2TextPort;
      await this.#v2Queue.enqueue(exportPath, async () => {
        const existing = await port.read(exportPath);
        if (existing === undefined && port.create) {
          await port.create(exportPath, content);
        } else if (existing !== undefined) {
          await port.write(exportPath, existing, content);
        }
      });
    }

    const formatLabels: Readonly<Record<Exclude<RecordExportFormat, "pdf-print-html">, string>> = {
      markdown: "Markdown",
      html: "HTML",
      json: "JSON",
      csv: "CSV",
    };
    const noticeMsg = messages.t("kanban", "records.exportedNotice", {
      format: formatLabels[format],
    });
    await this.#copyTextToClipboard(content, noticeMsg);
  }

  async #resolveBlockLineNumber(path: string, blockId?: string): Promise<number> {
    if (!blockId || !this.#v2TextPort) return 0;
    const content = await this.#v2TextPort.read(path);
    if (content === undefined) return 0;
    const located = locateAnchoredLine(content, { blockId });
    return located.ok ? located.lineNumber : 0;
  }

  async #jumpToNoteBlock(notePath: string, blockId?: string): Promise<void> {
    const lineNumber = await this.#resolveBlockLineNumber(notePath, blockId);
    if (this.#triPane) {
      await this.#triPane.navigateToJournalLine(notePath, lineNumber);
    } else {
      await this.#requireNavigator().openLine(notePath, lineNumber);
    }
  }

  async #runCopilotSquadPlan(goal: string, presetId: SquadPresetId): Promise<string> {
    const readiness = (this.#agentDeckRuntime?.snapshot.installedProviders ?? []).map((p) =>
      Object.freeze({ provider: p.catalog.id, installed: p.installed }),
    );
    const fallbackSubtasks = splitGoalBySquadTemplate(goal, presetId, readiness);
    const fallbackJson = JSON.stringify({ subtasks: fallbackSubtasks }, null, 2);

    if (!this.#acpDispatcher || !this.#hostPort?.isDesktop) {
      return fallbackJson;
    }
    const readyProvider = readiness.find((r) => r.installed)?.provider;
    if (!readyProvider) return fallbackJson;

    const prompt = [
      `Break the following goal into 2-4 parallelizable subtasks for squad preset "${presetId}".`,
      `Goal: ${goal}`,
      `Return STRICT JSON only: { "subtasks": [{ "id": "sub-1", "title": "...", "roleId": "backend|frontend|qa|custom", "provider": "${readyProvider}", "batch": 1, "touchPaths": ["src/..."] }] }`,
    ].join("\n\n");

    try {
      const outcome = await this.#acpDispatcher.dispatch({
        provider: readyProvider,
        permissionMode: "plan",
        destination: "background",
        prompt,
        title: `Copilot Squad Split: ${goal.slice(0, 48)}`,
      });
      const stdout = outcome.ok ? outcome.job.stdout?.trim() : "";
      return stdout && stdout.includes("[") ? stdout : fallbackJson;
    } catch {
      return fallbackJson;
    }
  }

  async #loadHistoricalJournal(logicalDate: LogicalDate, dateKey: string): Promise<void> {
    if (this.#stopping || this.#v2HistoricalJournalLoading.has(dateKey) || !this.#v2TextPort || !this.#pluginData) {
      return;
    }
    this.#v2HistoricalJournalLoading.add(dateKey);
    try {
      const settings = this.#pluginData.data.settings;
      const resolved = resolveDailyNotePath(logicalDate, {
        folder: settings.dailyNoteFolder,
        format: settings.dailyNoteFormat,
      });
      if (!resolved.ok) return;
      const dailyPath = resolved.path;
      const content = await this.#v2TextPort.read(dailyPath);
      if (this.#stopping) return;
      const parsed = content !== undefined
        ? parseJournalDocumentCached(dailyPath, content)
        : parseJournalDocument(dailyPath, "");
      if (this.#v2HistoricalJournalCache.has(dateKey)) {
        this.#v2HistoricalJournalCache.delete(dateKey);
      } else if (this.#v2HistoricalJournalCache.size >= 32) {
        const oldest = this.#v2HistoricalJournalCache.keys().next().value;
        if (oldest !== undefined) this.#v2HistoricalJournalCache.delete(oldest);
      }
      this.#v2HistoricalJournalCache.set(dateKey, parsed);
      this.#emitV2();
    } finally {
      this.#v2HistoricalJournalLoading.delete(dateKey);
    }
  }

  #invalidateHistoricalCacheForPath(path: string): void {
    if (this.#v2HistoricalJournalCache.size === 0) return;
    for (const [dateKey, doc] of [...this.#v2HistoricalJournalCache.entries()]) {
      if (doc.path === path) {
        this.#v2HistoricalJournalCache.delete(dateKey);
      }
    }
  }

  async #refreshV2Journal(): Promise<void> {
    if (this.#stopping) return;
    this.#resolvedMirrorsCache.clear();
    const path = this.#primaryPath();
    if (!path || !this.#v2TextPort) {
      this.#v2JournalDoc = undefined;
      return;
    }
    const content = await this.#v2TextPort.read(path);
    if (this.#stopping) return;
    this.#v2JournalDoc = content === undefined ? undefined : parseJournalDocumentCached(path, content);
    this.#emitV2();
    // The human swimlane reads this doc lazily; refresh the deck snapshot so a standalone
    // Agent Deck reflects the new daily-note blocks without waiting for the next poll.
    this.#agentDeckRuntime?.refreshSwimlaneTracks();
  }

  #currentV2Snapshot(logicalDate?: LogicalDate): PlannerV2Snapshot | undefined {
    const clock = this.#clock;
    const pluginData = this.#pluginData;
    const v2Settings = this.#v2Settings?.settings;
    if (!clock || !pluginData || !v2Settings) return undefined;

    const effectiveToday = this.#effectiveTodayDate();
    const targetDate = logicalDate ?? effectiveToday;
    const targetDateKey = `${String(targetDate.year).padStart(4, "0")}-${String(targetDate.month).padStart(2, "0")}-${String(targetDate.day).padStart(2, "0")}`;
    const isToday = sameDate(targetDate, effectiveToday);

    let doc: JournalDocument | undefined;
    if (isToday) {
      doc = this.#v2JournalDoc;
      if (!doc && this.#v2TextPort) {
        const resolved = resolveDailyNotePath(targetDate, {
          folder: pluginData.data.settings.dailyNoteFolder,
          format: pluginData.data.settings.dailyNoteFormat,
        });
        doc = parseJournalDocument(resolved.ok ? resolved.path : `${targetDateKey}.md`, "");
      }
    } else {
      doc = this.#v2HistoricalJournalCache.get(targetDateKey);
      if (!doc) {
        void this.#loadHistoricalJournal(targetDate, targetDateKey);
        const resolved = resolveDailyNotePath(targetDate, {
          folder: pluginData.data.settings.dailyNoteFolder,
          format: pluginData.data.settings.dailyNoteFormat,
        });
        doc = parseJournalDocument(resolved.ok ? resolved.path : `${targetDateKey}.md`, "");
      }
    }
    if (!doc) return undefined;

    const scheduleCfg = this.#resolveEffectiveScheduleConfig();
    const journalSpans = extractInnerTrackSpansFromJournal(doc, scheduleCfg.cutoffHour);
    const liveSpans = this.#agentDeckRuntime?.innerTrackSpansForDateKey(targetDateKey) ?? [];
    const seenSessionIds = new Set(journalSpans.map((s) => s.sessionId));
    const mergedSpans: InnerTrackSpan[] = [...journalSpans];
    for (const span of liveSpans) {
      if (!seenSessionIds.has(span.sessionId)) {
        seenSessionIds.add(span.sessionId);
        mergedSpans.push(span);
      }
    }

    // Single-source-of-truth collaboration metrics matching Right Agent Deck (`B4`)
    let collaborationSummary: CollaborationDaySummary | undefined;
    const deckSnap = this.#agentDeckRuntime?.snapshot;
    if (deckSnap) {
      const dm = isToday
        ? deckSnap.dayMetrics
        : (() => {
            const safeCutoff = Math.max(0, Math.min(12, Math.floor(scheduleCfg.cutoffHour)));
            const dayStartEpochMs = new Date(
              targetDate.year,
              targetDate.month - 1,
              targetDate.day,
              safeCutoff,
              0,
              0,
              0,
            ).getTime();
            const dayEndEpochMs = new Date(
              targetDate.year,
              targetDate.month - 1,
              targetDate.day + 1,
              safeCutoff,
              0,
              0,
              0,
            ).getTime();
            return computeAgentDeckDayMetrics(deckSnap.allSessions, {
              dayStartEpochMs,
              dayEndEpochMs,
              includeHourlyBuckets: false,
            });
          })();
      if (dm.dedupActiveMinutes > 0 || dm.sessionCount > 0) {
        collaborationSummary = Object.freeze({
          dedupActiveMinutes: dm.dedupActiveMinutes,
          totalTokens: dm.totalTokens,
          maxConcurrency: dm.maxConcurrency,
          agents: Object.freeze(
            dm.providers.map((p) =>
              Object.freeze({
                provider: p.provider,
                activeMinutes: p.dedupActiveMinutes,
                tokens: p.totalTokens,
                spanCount: p.sessionCount,
              }),
            ),
          ),
        });
      }
    }

    return Object.freeze({
      journal: doc,
      innerTracks: Object.freeze(mergedSpans),
      ...(collaborationSummary ? { collaborationSummary } : {}),
      pomodoroState: isToday ? this.#pomodoroState : createIdlePomodoroState(),
      nowEpochMs: clock.now(),
      defaultDurationMinutes: pluginData.data.settings.defaultDurationMinutes,
      defaultCustomPomodoroMinutes: v2Settings.defaultPomodoroMinutes,
      journalModeEnabled: v2Settings.journalModeEnabled,
      schedulePreset: v2Settings.schedulePreset,
      dayCutoffHour: v2Settings.dayCutoffHour,
    });
  }

  #currentLocalMinutesOfDay(): number {
    const clock = this.#requireClock();
    const nowMs = clock.now();
    const parts = zonedTimeParts(nowMs, clock.timeZone());
    return parts.hour * 60 + parts.minute + (((nowMs % 60_000) + 60_000) % 60_000) / 60_000;
  }

  #clearPomodoroTimer(): void {
    if (this.#pomodoroTimer !== undefined) {
      clearInterval(this.#pomodoroTimer);
      this.#pomodoroTimer = undefined;
    }
  }

  #ensurePomodoroTimer(): void {
    if (this.#pomodoroTimer !== undefined || this.#stopping) return;
    this.#pomodoroTimer = setInterval(() => {
      if (this.#stopping || !this.#pomodoroState.active) {
        this.#clearPomodoroTimer();
        return;
      }
      if (this.#pomodoroState.paused) return;
      const clock = this.#clock;
      if (!clock) return;
      const projection = projectPomodoro(this.#pomodoroState, clock.now());
      if (projection.finished) {
        void this.#stopV2Pomodoro(true).catch((error) => this.#reportError(error));
        return;
      }
      this.#emitV2();
    }, 1_000);
  }

  #togglePauseV2Pomodoro(): void {
    if (!this.#pomodoroState.active) return;
    const nowEpochMs = this.#requireClock().now();
    if (this.#pomodoroState.paused) {
      this.#pomodoroState = resumePomodoro(this.#pomodoroState, nowEpochMs);
      this.#ensurePomodoroTimer();
      new Notice(this.#requireMessages().t("planner", "v2.noticePomodoroResumed"), 3_000);
    } else {
      this.#pomodoroState = pausePomodoro(this.#pomodoroState, nowEpochMs);
      new Notice(this.#requireMessages().t("planner", "v2.noticePomodoroPaused"), 3_000);
    }
    this.#emitV2();
  }

  async #startV2Pomodoro(
    preset: PomodoroPreset,
    customMinutes?: number,
    boundTask?: PomodoroBoundTask,
  ): Promise<void> {
    const clock = this.#requireClock();
    const nowEpochMs = clock.now();
    const startMinutesOfDay = this.#currentLocalMinutesOfDay();
    const input = {
      preset,
      ...(customMinutes !== undefined ? { customMinutes } : {}),
      startedAtEpochMs: nowEpochMs,
      startMinutesOfDay,
      ...(boundTask ? { boundTask } : {}),
    };

    if (this.#pomodoroState.active) {
      const switched = switchPomodoroTask(this.#pomodoroState, input, nowEpochMs);
      this.#pomodoroState = switched.nextState;
      await this.#persistPomodoroSettlement(switched.settlement);
      if (switched.pausePreviousTask && this.#v2Queue && this.#v2TextPort) {
        const prev = switched.pausePreviousTask;
        await updateTaskStatus(
          this.#v2Queue,
          this.#v2TextPort,
          prev.path,
          {
            ...(prev.blockId !== undefined ? { blockId: prev.blockId } : {}),
            lineNumber: prev.lineNumber,
          },
          "PAUSED",
        );
      }
    } else {
      this.#pomodoroState = startPomodoro(this.#pomodoroState, input);
    }

    if (boundTask && this.#v2Queue && this.#v2TextPort) {
      await updateTaskStatus(
        this.#v2Queue,
        this.#v2TextPort,
        boundTask.path,
        {
          ...(boundTask.blockId !== undefined ? { blockId: boundTask.blockId } : {}),
          lineNumber: boundTask.lineNumber,
        },
        "DOING",
      );
    }

    this.#ensurePomodoroTimer();
    this.#emitV2();
    new Notice(
      this.#requireMessages().t("planner", "v2.noticePomodoroStarted", {
        minutes: this.#pomodoroState.plannedDurationMinutes,
      }),
      4_000,
    );
    await this.#refreshV2Journal();
  }

  async #stopV2Pomodoro(completedNaturally: boolean): Promise<void> {
    this.#clearPomodoroTimer();
    if (!this.#pomodoroState.active) return;
    const clock = this.#requireClock();
    const settlement = settlePomodoro(this.#pomodoroState, clock.now());
    this.#pomodoroState = settlement.nextState;
    this.#emitV2();
    this.#agentDeckRuntime?.refreshSwimlaneTracks();

    if (completedNaturally && this.#v2Settings?.settings.pomodoroChimeEnabled) {
      playPomodoroChime(typeof window !== "undefined" ? window : null);
    }

    if (!settlement.shouldWriteBack) {
      new Notice(this.#requireMessages().t("planner", "v2.noticePomodoroCancelledShort"), 4_000);
      return;
    }

    await this.#persistPomodoroSettlement(settlement);
    new Notice(
      this.#requireMessages().t("planner", "v2.noticePomodoroStopped", {
        minutes: settlement.elapsedMinutes,
      }),
      4_000,
    );
    await this.#refreshV2Journal();
  }

  async #persistPomodoroSettlement(
    settlement: ReturnType<typeof settlePomodoro>,
  ): Promise<void> {
    if (
      !settlement.shouldWriteBack
      || !settlement.timingChildLine
      || settlement.startMinutes === null
      || settlement.endMinutes === null
      || !settlement.settledBoundTask
      || !this.#v2Queue
      || !this.#v2TextPort
      || !this.#v2Settings
    ) {
      return;
    }
    const target = settlement.settledBoundTask;
    const outcome = await writePomodoroTiming(
      this.#v2Queue,
      this.#v2TextPort,
      target.path,
      {
        ...(target.blockId !== undefined ? { blockId: target.blockId } : {}),
        lineNumber: target.lineNumber,
      },
      settlement.timingChildLine,
      this.#v2Settings.settings.timingWriteStyle,
      settlement.startMinutes,
      settlement.endMinutes,
    );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
    }
  }

  async #togglePomodoroCommand(): Promise<void> {
    if (this.#pomodoroState.active) {
      await this.#stopV2Pomodoro(false);
      return;
    }
    const defaultMins = this.#v2Settings?.settings.defaultPomodoroMinutes ?? 25;
    const preset: PomodoroPreset = defaultMins === 15 ? 15 : defaultMins === 25 ? 25 : "custom";
    await this.#startV2Pomodoro(preset, preset === "custom" ? defaultMins : undefined);
  }

  async #applyTaskStatus(task: JournalTaskNode, nextStatus: V2TaskStatus): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const outcome = await updateTaskStatus(
      this.#v2Queue,
      this.#v2TextPort,
      task.path,
      {
        ...(task.blockId !== undefined ? { blockId: task.blockId } : {}),
        lineNumber: task.lineNumber,
        expectedLineText: task.rawFirstLine,
      },
      nextStatus,
    );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    await this.#refreshV2Journal();
  }

  async #handleV2TaskAction(action: TaskContextMenuAction): Promise<void> {
    if (action.kind === "jump-to-line") {
      await this.#requireNavigator().openLine(action.path, action.lineNumber);
      return;
    }
    if (action.kind === "stop-pomodoro") {
      await this.#stopV2Pomodoro(false);
      return;
    }
    if (action.kind === "start-pomodoro") {
      const bound: PomodoroBoundTask = Object.freeze({
        id: action.task.id,
        ...(action.task.blockId !== undefined ? { blockId: action.task.blockId } : {}),
        path: action.task.path,
        lineNumber: action.task.lineNumber,
        title: action.task.title,
        ...(action.task.estimateMinutes !== undefined ? { estimateMinutes: action.task.estimateMinutes } : {}),
      });
      await this.#startV2Pomodoro(action.preset, action.customMinutes, bound);
      return;
    }
    if (action.kind === "set-status") {
      await this.#applyTaskStatus(action.task, action.status);
      return;
    }
    if (action.kind === "set-priority" && this.#v2Queue && this.#v2TextPort) {
      const outcome = await updateTaskPriority(
        this.#v2Queue,
        this.#v2TextPort,
        action.task.path,
        {
          ...(action.task.blockId !== undefined ? { blockId: action.task.blockId } : {}),
          lineNumber: action.task.lineNumber,
          expectedLineText: action.task.rawFirstLine,
        },
        action.priority,
      );
      if (!outcome.ok) {
        new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
        return;
      }
      await this.#refreshV2Journal();
    }
  }

  async #organizeCurrentJournalLayout(mode?: OrganizeGroupMode): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const activeFile = this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path;
    const targetPath = this.#primaryPath() ?? activeFile;
    if (!targetPath) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    const groupMode = mode ?? this.#v2Settings?.settings.defaultOrganizeGroupMode ?? "status";
    const outcome = await applyOrganizeJournalLayout(this.#v2Queue, this.#v2TextPort, targetPath, {
      groupMode,
    });
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    if (!outcome.changed || !outcome.meta) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeOrganizeUnchanged"), 4_000);
      return;
    }
    new Notice(
      this.#requireMessages().t("planner", "v2.noticeOrganized", outcome.meta.counts),
      4_000,
    );
    await this.#refreshV2Journal();
  }

  async #archiveCompletedAiFromToday(): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort || !this.#v2Settings || !this.#clock) return;
    const sourcePath = this.#primaryPath();
    if (!sourcePath) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeArchiveNone"), 4_000);
      return;
    }
    const sourceText = await this.#v2TextPort.read(sourcePath);
    if (sourceText === undefined) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeArchiveNone"), 4_000);
      return;
    }
    const today = this.#effectiveTodayDate();
    const dateKey = `${String(today.year).padStart(4, "0")}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
    const settings = this.#v2Settings.settings;
    // Preview against the real archive content (read-only) so tasks already archived by
    // `^blockId` are not inflated in the "N ready to archive" count; Cancel still never writes.
    const existingArchive = await this.#v2TextPort.read(settings.archiveNotePath) ?? "";
    const preview = archiveCompletedAiTasks(sourceText, dateKey, existingArchive, {
      insertOrder: settings.archiveInsertOrder,
    });
    if (preview.archivedCount === 0) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeArchiveNone"), 4_000);
      return;
    }
    const modal = new ArchiveModal(this.app, {
      completedCount: preview.archivedCount,
      initialTargetPath: settings.archiveNotePath,
      initialInsertOrder: settings.archiveInsertOrder,
      suggestions: [settings.archiveNotePath],
      locale: this.#requireMessages().locale,
      onConfirm: async ({ targetPath, insertOrder }) => {
        if (targetPath !== settings.archiveNotePath || insertOrder !== settings.archiveInsertOrder) {
          await this.#v2Settings?.update({
            archiveNotePath: targetPath,
            archiveInsertOrder: insertOrder,
          });
        }
        if (!this.#v2Queue || !this.#v2TextPort) return;
        const outcome = await applyArchiveCompletedAiTasks(
          this.#v2Queue,
          this.#v2TextPort,
          sourcePath,
          targetPath,
          dateKey,
          { insertOrder },
        );
        if (!outcome.ok) {
          new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
          return;
        }
        if (outcome.archivedCount === 0) {
          new Notice(this.#requireMessages().t("planner", "v2.noticeArchiveNone"), 4_000);
          return;
        }
        new Notice(
          this.#requireMessages().t("planner", "v2.noticeArchived", {
            count: outcome.archivedCount,
            duration: formatDurationCompact(outcome.totalMinutes),
          }),
          4_000,
        );
        await this.#refreshV2Journal();
      },
      onCancel: () => undefined,
    });
    modal.open();
  }

  async #confirmActiveReviewTask(): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeReviewNotFound"), 4_000);
      return;
    }
    const lineNumber = view.editor.getCursor().line;
    const lineText = view.editor.getLine(lineNumber);
    if (!/\bTOREVIEW\b/.test(lineText)) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeReviewNotFound"), 4_000);
      return;
    }
    const endMinutes = Math.floor(this.#currentLocalMinutesOfDay()) % 1440;
    const doc = parseJournalDocument(view.file.path, view.editor.getValue());
    const findTaskAtLine = (nodes: readonly JournalTaskNode[]): JournalTaskNode | undefined => {
      for (const n of nodes) {
        if (n.lineNumber === lineNumber) return n;
        const child = findTaskAtLine(n.children);
        if (child) return child;
      }
      return undefined;
    };
    const taskNode = findTaskAtLine(doc.tasks);
    let startMinutes = (endMinutes - 15 + 1440) % 1440;
    if (taskNode?.timingBlocks[0]) {
      startMinutes = taskNode.timingBlocks[0].startMinutes;
    } else if (taskNode) {
      const linkedSession = this.#agentDeckRuntime?.snapshot.allSessions.find(
        (s) =>
          (taskNode.blockId && s.boundBlockId === taskNode.blockId)
          || taskNode.sessionLinks.some((link) => link.sessionId === s.sessionId),
      );
      if (linkedSession && this.#clock) {
        const startParts = zonedTimeParts(linkedSession.startedAtEpochMs, this.#clock.timeZone());
        const sessionStartMin = startParts.hour * 60 + startParts.minute;
        if (sessionStartMin >= 0 && sessionStartMin < endMinutes) {
          startMinutes = sessionStartMin;
        } else if (linkedSession.activeMinutes > 0) {
          startMinutes = Math.max(0, endMinutes - Math.round(linkedSession.activeMinutes));
        }
      } else if (taskNode.estimateMinutes && taskNode.estimateMinutes > 0) {
        startMinutes = Math.max(0, endMinutes - taskNode.estimateMinutes);
      }
    }
    const outcome = await confirmTaskUnderReview(
      this.#v2Queue,
      this.#v2TextPort,
      view.file.path,
      { lineNumber, expectedLineText: lineText },
      startMinutes,
      endMinutes,
    );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    new Notice(this.#requireMessages().t("planner", "v2.noticeReviewConfirmed"), 4_000);
    await this.#refreshV2Journal();
  }

  async #scanAgentSessionsCommand(): Promise<void> {
    if (!this.#agentDeckRuntime) return;
    await this.#refreshV2Journal();
    const snap = await this.#agentDeckRuntime.scanNow();
    new Notice(
      this.#requireMessages().t("planner", "v2.noticeAgentScanComplete", {
        count: snap.allSessions.length,
      }),
      4_000,
    );
  }

  async #setPassiveAutoLog(enabled: boolean): Promise<void> {
    if (!this.#v2Settings || this.#passiveToggleInFlight) return;
    this.#passiveToggleInFlight = true;
    try {
      if (enabled) {
        this.#passiveAutoLogEnabledAtEpochMs = this.#clock?.now() ?? Date.now();
      } else {
        this.#passiveAutoLogEnabledAtEpochMs = undefined;
      }
      await this.#v2Settings.update({ passiveAutoLogEnabled: enabled });
      new Notice(
        this.#requireMessages().t(
          "planner",
          enabled ? "v2.noticePassiveAutoLogOn" : "v2.noticePassiveAutoLogOff",
        ),
        4_000,
      );
      this.#emitV2();
    } finally {
      this.#passiveToggleInFlight = false;
    }
  }

  async #togglePrimaryAgent(provider: AgentProviderId): Promise<void> {
    if (!this.#v2Settings) return;
    const current = [...this.#v2Settings.settings.primaryAgents];
    const idx = current.indexOf(provider);
    let evicted: AgentProviderId | undefined;
    if (idx >= 0) {
      current.splice(idx, 1);
    } else {
      if (current.length >= MAX_PRIMARY_AGENTS) evicted = current.shift();
      current.push(provider);
    }
    await this.#v2Settings.update({ primaryAgents: normalizePrimaryAgents(current) });
    if (evicted) {
      new Notice(
        this.#agentDeckMessages().t("agentDeck", "matrix.primaryReplaced", {
          removed: evicted,
          added: provider,
        }),
        4_000,
      );
    }
    await this.#agentDeckRuntime?.scanNow();
  }

  async #addCustomAcpProvider(config: CustomAcpProviderEntry): Promise<void> {
    if (!this.#v2Settings) return;
    const next = [
      ...this.#v2Settings.settings.customAcpProviders.filter((c) => c.id !== config.id),
      config,
    ];
    await this.#v2Settings.update({ customAcpProviders: next });
    await this.#agentDeckRuntime?.scanNow();
  }

  async #jumpToDoingTask(): Promise<void> {
    const path = this.#primaryPath();
    if (!path) return;
    const doc = this.#v2JournalDoc;
    const doingTask = doc?.tasks.find(
      (t) => t.status === "DOING" || t.status === "DELEGATED" || t.status === "NEEDOK?",
    );
    const doingSection = doc?.sections.find((s) => s.heading.includes("正在做"));
    const targetLine = doingTask?.lineNumber ?? doingSection?.startLine ?? 0;
    await this.#requireNavigator().openLine(path, targetLine);
  }

  async #openSessionTarget(session: DeduplicatedSession): Promise<void> {
    const primaryPath = this.#primaryPath();
    const targetPath = session.boundNotePath ?? primaryPath;
    if (targetPath) {
      const doc = this.#v2JournalDoc;
      const matched = doc?.tasks.find(
        (t) =>
          (session.boundBlockId && t.blockId === session.boundBlockId)
          || t.sessionLinks.some((link) => link.sessionId === session.sessionId),
      );
      if (matched) {
        await this.#requireNavigator().openLine(targetPath, matched.lineNumber);
        return;
      }
      if (session.boundNotePath) {
        await this.#jumpToNoteBlock(session.boundNotePath, session.boundBlockId);
        return;
      }
    }
    const workspaceLabel = session.workspacePath ?? session.projectName ?? session.provider;
    new Notice(
      this.#agentDeckMessages().t("agentDeck", "session.unboundNotice", {
        workspace: workspaceLabel,
      }),
      4_000,
    );
  }

  async #openPlannerForDateKey(dateKey: string): Promise<void> {
    const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(dateKey);
    if (!match) return;
    const targetDate: LogicalDate = {
      year: Number.parseInt(match[1]!, 10),
      month: Number.parseInt(match[2]!, 10),
      day: Number.parseInt(match[3]!, 10),
    };
    const existing = this.app.workspace.getLeavesOfType(PLANNER_VIEW_TYPE);
    const primaryLeaf = existing[0];
    if (primaryLeaf) {
      await primaryLeaf.setViewState({
        type: PLANNER_VIEW_TYPE,
        active: true,
        state: {
          ...primaryLeaf.getViewState().state,
          logicalDate: { ...targetDate },
        },
      });
      await this.app.workspace.revealLeaf(primaryLeaf);
      return;
    }
    await openPlannerView(this.app, targetDate);
  }

  async #syncPassiveSessionsToDaily(sessions: readonly DeduplicatedSession[]): Promise<void> {
    if (this.#passiveSyncInFlight) return;
    const path = this.#primaryPath();
    if (!path || !this.#v2Queue || !this.#v2TextPort || !this.#v2Settings || !this.#clock) return;
    this.#passiveSyncInFlight = true;
    try {
      const settings = this.#v2Settings.settings;
      const tz = this.#clock.timeZone();
      const nowEpochMs = this.#clock.now();
      const safeCutoff = Math.max(0, Math.min(12, Math.floor(this.#resolveEffectiveScheduleConfig().cutoffHour)));
      const logical = this.#effectiveTodayDate();
      const dayWindowStartMs = new Date(logical.year, logical.month - 1, logical.day, safeCutoff, 0, 0, 0).getTime();
      const dayWindowEndMs = new Date(logical.year, logical.month - 1, logical.day + 1, safeCutoff, 0, 0, 0).getTime();

      // Group sessions targeting the same bound task so multi-session `🤖 协作汇总` is emitted cleanly
      const currentText = await this.#v2TextPort.read(path);
      const currentDoc = currentText !== undefined ? parseJournalDocument(path, currentText) : this.#v2JournalDoc;
      const flatTasks: JournalTaskNode[] = [];
      const walk = (nodes: readonly JournalTaskNode[]): void => {
        for (const n of nodes) {
          flatTasks.push(n);
          if (n.children.length > 0) walk(n.children);
        }
      };
      if (currentDoc) walk(currentDoc.tasks);

      const existingBoundBlockIds = new Set<string>();
      const existingBoundSessionIds = new Set<string>();
      for (const task of flatTasks) {
        if (task.blockId) existingBoundBlockIds.add(task.blockId);
        for (const link of task.sessionLinks) {
          if (link.sessionId) existingBoundSessionIds.add(link.sessionId);
        }
      }

      const selectedSessions = selectPassiveSessionsForSync(sessions, {
        nowEpochMs,
        dayWindowStartMs,
        dayWindowEndMs,
        ...(this.#passiveAutoLogEnabledAtEpochMs !== undefined
          ? { sinceToggleEpochMs: this.#passiveAutoLogEnabledAtEpochMs }
          : {}),
        maxSessionsPerPass: 10,
        existingBoundBlockIds,
        existingBoundSessionIds,
      });
      if (selectedSessions.length === 0) return;

      const groups = new Map<string, DeduplicatedSession[]>();
      const groupKeyFor = (session: DeduplicatedSession): string => {
        if (session.boundBlockId) return `block:${session.boundBlockId}`;
        const matched = flatTasks.find(
          (t) =>
            t.sessionLinks.some(
              (link) =>
                link.sessionId === session.sessionId
                || link.uri.includes(`/${session.sessionId}`)
                || link.uri.includes(`session=${session.sessionId}`),
            ),
        );
        if (matched) return `task:${matched.blockId ?? matched.lineNumber}`;
        return `solo:${session.sessionId}`;
      };
      for (const session of selectedSessions) {
        const key = groupKeyFor(session);
        const list = groups.get(key) ?? [];
        list.push(session);
        groups.set(key, list);
      }

      for (const session of selectedSessions) {
        if (this.#stopping) return;
        const group = groups.get(groupKeyFor(session));
        await syncSessionToJournal(
          this.#v2Queue,
          this.#v2TextPort,
          path,
          session,
          {
            ...liveAutoLoggerOptions(settings),
            minutesOfDayFromEpoch: (epochMs) => {
              const parts = zonedTimeParts(epochMs, tz);
              return parts.hour * 60 + parts.minute;
            },
          },
          group && group.length >= 2 ? group : undefined,
        );
      }
      await this.#refreshV2Journal();
    } finally {
      this.#passiveSyncInFlight = false;
    }
  }

  #vaultNoteLookup(): VaultNoteLookupPort {
    return Object.freeze({
      readNoteByLink: async (linkTarget: string) => {
        const cleaned = linkTarget.trim();
        const candidatePaths = cleaned.toLowerCase().endsWith(".md")
          ? [cleaned]
          : [`${cleaned}.md`, cleaned];
        for (const candidate of candidatePaths) {
          const abstract = this.app.vault.getAbstractFileByPath(candidate);
          if (abstract instanceof TFile) {
            const content = await this.app.vault.cachedRead(abstract);
            return Object.freeze({ path: abstract.path, content });
          }
        }
        const match = this.app.vault
          .getMarkdownFiles()
          .find((f) => f.basename.toLowerCase() === cleaned.toLowerCase() || f.path.toLowerCase().endsWith(`/${cleaned.toLowerCase()}.md`));
        if (!match) return undefined;
        const content = await this.app.vault.cachedRead(match);
        return Object.freeze({ path: match.path, content });
      },
      listNotesInFolder: async (folder: string) => {
        const prefix = `${folder.replace(/\/+$/, "")}/`;
        const files = this.app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(prefix));
        const loaded = await Promise.all(
          files.map(async (f) => Object.freeze({ path: f.path, content: await this.app.vault.cachedRead(f) })),
        );
        return Object.freeze(loaded);
      },
    });
  }

  async #openDispatchModalForTask(
    payload: TaskDragPayload,
    explicitProvider?: AgentProviderId,
  ): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort || !this.#acpDispatcher || !this.#v2Settings) return;
    const markdown = await this.#v2TextPort.read(payload.path);
    if (markdown === undefined) return;
    const lines = markdown.split(/\r?\n/);
    const expectedLineText = lines[payload.lineNumber];
    const parsedLine = parseV2ListLine(expectedLineText ?? "");
    const previewDoc = parseJournalDocument(payload.path, markdown);
    const flatTasks: JournalTaskNode[] = [];
    const collectTasks = (nodes: readonly JournalTaskNode[]): void => {
      for (const node of nodes) {
        flatTasks.push(node);
        if (node.children.length > 0) collectTasks(node.children);
      }
    };
    collectTasks(previewDoc.tasks);
    const taskNode = flatTasks.find(
      (task) => (payload.blockId !== undefined && task.blockId === payload.blockId)
        || task.lineNumber === payload.lineNumber,
    );
    // A task previously delegated to a non-Claude agent must default to that agent so
    // "continue session" never resumes a foreign session id through the wrong CLI.
    const provider = explicitProvider
      ?? parsedLine?.mention?.provider
      ?? taskNode?.sessionLinks[0]?.provider
      ?? this.#v2Settings.settings.primaryAgents[0]
      ?? "claude";
    const linkedSessionIds = new Set(taskNode?.sessionLinks.map((link) => link.sessionId) ?? []);
    const recentSessions = [...(this.#agentDeckRuntime?.snapshot.allSessions ?? [])]
      .sort((left, right) => right.lastActiveAtEpochMs - left.lastActiveAtEpochMs)
      .slice(0, 16);
    const sessionPool = new Map(recentSessions.map((session) => [session.sessionId, session]));
    for (const session of this.#agentDeckRuntime?.snapshot.allSessions ?? []) {
      if (linkedSessionIds.has(session.sessionId)) sessionPool.set(session.sessionId, session);
    }
    const modalSessions = [...sessionPool.values()]
      .sort((left, right) => {
        const linkedDiff = Number(linkedSessionIds.has(right.sessionId)) - Number(linkedSessionIds.has(left.sessionId));
        if (linkedDiff !== 0) return linkedDiff;
        return right.lastActiveAtEpochMs - left.lastActiveAtEpochMs;
      })
      .map((session) => Object.freeze({
        sessionId: session.sessionId,
        provider: session.provider,
        title: session.title,
        status: session.status,
        linked: linkedSessionIds.has(session.sessionId),
        lastActiveAtEpochMs: session.lastActiveAtEpochMs,
      }));
    const preferredResumeSessionId = taskNode?.sessionLinks.find((link) => link.provider === provider)?.sessionId;
    const recentFolders = [
      ...new Set(
        (this.#agentDeckRuntime?.snapshot.allSessions ?? [])
          .map((s) => s.workspacePath)
          .filter((w): w is string => isPlausibleWorkspaceDirPath(w)),
      ),
    ];

    const context = await composeDispatchContext(payload.path, markdown, payload.lineNumber, {
      vault: this.#vaultNoteLookup(),
      memoryLookup: createDreamingMemoryLookup(() => this.#loadStoredMemories()),
      recentProjectPaths: recentFolders,
      memoryFolder: this.#v2Settings.settings.memoryFolder,
    });
    // Compose draft purely in memory first — only materialize to disk on Send (zero orphan drafts on Cancel!)
    const nowEpochMs = this.#requireClock().now();
    const plannedDraftPath = buildPromptDraftPath(context.taskTitle, undefined, nowEpochMs);
    const initialPrompt = renderPromptDraftMarkdown({
      context,
      provider,
      ...(parsedLine?.mention?.model ? { model: parsedLine.mention.model } : {}),
      ...(parsedLine?.mention?.effort ? { effort: parsedLine.mention.effort } : {}),
      permissionMode: "plan",
      destination: "background",
      ...(context.resolvedCwd ? { cwd: context.resolvedCwd } : {}),
      nowEpochMs,
    });
    const availableProviders = [
      ...new Set<AgentProviderId>([
        ...(this.#agentDeckRuntime?.snapshot.installedProviders ?? [])
          .filter((p) => p.installed)
          .map((p) => p.catalog.id),
        ...this.#v2Settings.settings.customAcpProviders
          .filter((c) => c.enabled)
          .map((c) => c.id),
      ]),
    ];

    const modal = new DispatchModal(this.app, {
      provider,
      availableProviders,
      ...(parsedLine?.mention?.model ? { model: parsedLine.mention.model } : {}),
      ...(parsedLine?.mention?.effort ? { effort: parsedLine.mention.effort } : {}),
      context,
      initialPrompt,
      draftPath: plannedDraftPath,
      recentFolders,
      sessions: modalSessions,
      initialDispatchMode: linkedSessionIds.size > 0 ? "continue" : "new",
      ...(preferredResumeSessionId ? { initialResumeSessionId: preferredResumeSessionId } : {}),
      locale: this.#requireMessages().locale,
      onConfirm: async (confirmed) => {
        if (!this.#acpDispatcher) return;
        const targetDraftPath = confirmed.draftPath ?? plannedDraftPath;
        if (targetDraftPath && this.#v2Queue && this.#v2TextPort) {
          const port = this.#v2TextPort;
          await this.#v2Queue.enqueue(targetDraftPath, async () => {
            const existing = await port.read(targetDraftPath);
            if (existing === undefined && port.create) {
              await port.create(targetDraftPath, confirmed.prompt);
            } else if (existing !== undefined) {
              await port.write(targetDraftPath, existing, confirmed.prompt);
            }
          });
        }
        const customAcp = this.#v2Settings?.settings.customAcpProviders.find(
          (c) => c.id === confirmed.provider,
        );
        const outcome = await this.#acpDispatcher.dispatch({
          provider: confirmed.provider,
          ...(confirmed.model ? { model: confirmed.model } : {}),
          ...(confirmed.effort ? { effort: confirmed.effort } : {}),
          permissionMode: confirmed.permissionMode,
          destination: confirmed.destination,
          prompt: confirmed.prompt,
          ...(targetDraftPath ? { draftPath: targetDraftPath } : {}),
          preferRequestPrompt: confirmed.promptModified,
          ...(confirmed.cwd ? { cwd: confirmed.cwd } : {}),
          ...(confirmed.dispatchMode ? { dispatchMode: confirmed.dispatchMode } : {}),
          ...(confirmed.resumeSessionId ? { resumeSessionId: confirmed.resumeSessionId } : {}),
          ...(confirmed.resumeSessionProvider
            ? { resumeSessionProvider: confirmed.resumeSessionProvider }
            : {}),
          title: context.taskTitle,
          sourcePath: payload.path,
          sourceAnchor: {
            ...(payload.blockId ? { blockId: payload.blockId } : {}),
            lineNumber: payload.lineNumber,
            ...(expectedLineText !== undefined ? { expectedLineText } : {}),
          },
          ...(customAcp ? { customAcp } : {}),
        });
        if (!outcome.ok) {
          new Notice(outcome.reason, 5_000);
        }
        this.#triPane?.notifyJournalMutated(payload.path, payload.lineNumber);
        await this.#refreshV2Journal();
      },
    });
    modal.open();
  }

  async #onTaskDroppedOnAgent(
    payload: TaskDragPayload,
    provider: AgentProviderId,
    shiftKey: boolean,
  ): Promise<void> {
    await handleTaskDroppedOnAgent(
      payload,
      provider,
      { shiftKey },
      {
        openDispatchModal: (taskPayload, targetProvider) =>
          this.#openDispatchModalForTask(taskPayload, targetProvider),
        dispatchImmediate: async (taskPayload, targetProvider) => {
          if (!this.#v2Queue || !this.#v2TextPort || !this.#acpDispatcher || !this.#v2Settings) return;
          const markdown = await this.#v2TextPort.read(taskPayload.path);
          if (markdown === undefined) return;
          const recentFolders = [
            ...new Set(
              (this.#agentDeckRuntime?.snapshot.allSessions ?? [])
                .map((s) => s.workspacePath)
                .filter((w): w is string => isPlausibleWorkspaceDirPath(w)),
            ),
          ];
          const context = await composeDispatchContext(taskPayload.path, markdown, taskPayload.lineNumber, {
            vault: this.#vaultNoteLookup(),
            memoryLookup: createDreamingMemoryLookup(() => this.#loadStoredMemories()),
            recentProjectPaths: recentFolders,
            memoryFolder: this.#v2Settings.settings.memoryFolder,
          });
          const lines = markdown.split(/\r?\n/);
          const expectedLineText = lines[taskPayload.lineNumber];
          const parsedLine = parseV2ListLine(expectedLineText ?? "");
          const draft = await materializePromptDraft(this.#v2Queue, this.#v2TextPort, {
            context,
            provider: targetProvider,
            ...(parsedLine?.mention?.model ? { model: parsedLine.mention.model } : {}),
            ...(parsedLine?.mention?.effort ? { effort: parsedLine.mention.effort } : {}),
            permissionMode: "plan",
            destination: "background",
            ...(context.resolvedCwd ? { cwd: context.resolvedCwd } : {}),
            nowEpochMs: this.#requireClock().now(),
          });
          const customAcp = this.#v2Settings.settings.customAcpProviders.find(
            (c) => c.id === targetProvider,
          );
          const outcome = await this.#acpDispatcher.dispatch({
            provider: targetProvider,
            ...(parsedLine?.mention?.model ? { model: parsedLine.mention.model } : {}),
            ...(parsedLine?.mention?.effort ? { effort: parsedLine.mention.effort } : {}),
            permissionMode: "plan",
            destination: "background",
            prompt: draft.content,
            draftPath: draft.draftPath,
            ...(context.resolvedCwd ? { cwd: context.resolvedCwd } : {}),
            title: context.taskTitle,
            sourcePath: taskPayload.path,
            sourceAnchor: {
              ...(taskPayload.blockId ? { blockId: taskPayload.blockId } : {}),
              lineNumber: taskPayload.lineNumber,
              ...(expectedLineText !== undefined ? { expectedLineText } : {}),
            },
            ...(customAcp ? { customAcp } : {}),
          });
          if (!outcome.ok) new Notice(outcome.reason, 5_000);
          this.#triPane?.notifyJournalMutated(taskPayload.path, taskPayload.lineNumber);
          await this.#refreshV2Journal();
        },
      },
    );
  }

  async #handleSessionDroppedOnLine(
    path: string,
    lineNumber: number,
    session: SessionDragPayload,
    altKey: boolean,
  ): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const outcome = await handleSessionDroppedOnEditorLine(
      this.#v2Queue,
      this.#v2TextPort,
      path,
      lineNumber,
      session,
      { altKey, dropPolicy: "merge-default" },
    );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    this.#triPane?.notifyJournalMutated(path, lineNumber);
    await this.#refreshV2Journal();
  }

  async #openSquadWorkbenchModal(initialGoal?: string, initialProjectName?: string): Promise<void> {
    if (!this.#squadOrchestrator) return;
    const targetPath =
      this.#primaryPath()
      ?? this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path
      ?? "Today.md";
    const readiness = (this.#agentDeckRuntime?.snapshot.installedProviders ?? []).map((p) =>
      Object.freeze({ provider: p.catalog.id, installed: p.installed }),
    );
    const recentFolders = [
      ...new Set(
        (this.#agentDeckRuntime?.snapshot.allSessions ?? [])
          .map((s) => s.workspacePath)
          .filter((w): w is string => isPlausibleWorkspaceDirPath(w)),
      ),
    ];
    const modal = new WorkbenchModal(this.app, {
      initialTargetNotePath: targetPath,
      ...(initialProjectName ? { initialProjectName } : {}),
      ...(initialGoal ? { initialGoal } : {}),
      recentFolders,
      readiness,
      locale: this.#requireMessages().locale,
      onCopilotPlan: (goal, presetId) => this.#runCopilotSquadPlan(goal, presetId),
      onDispatchSquad: async (submission) => {
        if (!this.#squadOrchestrator) return;
        await this.#squadOrchestrator.runSquad({
          projectName: submission.projectName,
          ...(submission.cwd ? { cwd: submission.cwd } : {}),
          targetNotePath: submission.targetNotePath,
          goal: submission.goal,
          subtasks: submission.subtasks,
          permissionMode: submission.permissionMode,
          stewardEnabled: submission.stewardEnabled,
          stewardProvider: submission.stewardProvider,
          autoFollowUp: submission.autoFollowUp,
          readiness,
        });
        this.#triPane?.notifyJournalMutated(submission.targetNotePath);
        await this.#refreshV2Journal();
      },
    });
    modal.open();
  }

  async #submitInboxReply(
    item: PendingReplyItem,
    answerText: string,
    mode: ReplyActionMode,
  ): Promise<void> {
    if (!this.#hostPort || !this.#v2Queue || !this.#v2TextPort) return;
    // Mark the question handled BEFORE committing the programmatic journal write so
    // `editor-change` never re-fires `send-and-resume` for `record-only` or double-dispatches.
    const suppressedKeys = this.#replyWatcher?.markQuestionHandled(item) ?? [];
    const outcome = await sendReplyAndResume(
      {
        host: this.#hostPort,
        queue: this.#v2Queue,
        textPort: this.#v2TextPort,
        ...(this.#guardrailEnforcer ? { guardrails: this.#guardrailEnforcer } : {}),
        customAcpByProvider: (provider) =>
          this.#v2Settings?.settings.customAcpProviders.find((c) => c.id === provider),
        getTimeoutMs: () => this.#v2Settings?.settings.dispatchTimeoutMs ?? 900_000,
      },
      item,
      answerText,
      mode,
    );
    if (outcome.wroteJournal && item.sourcePath) {
      const updated = await this.#v2TextPort.read(item.sourcePath).catch(() => undefined);
      if (updated !== undefined) {
        this.#replyWatcher?.seedDocument(item.sourcePath, updated);
      }
    } else if (!outcome.ok && suppressedKeys.length > 0) {
      this.#replyWatcher?.unmarkQuestionKeys(suppressedKeys);
    }
    if (!outcome.ok && outcome.error) {
      new Notice(outcome.error, 5_000);
    } else if (outcome.ok) {
      new Notice(
        this.#agentDeckMessages().t(
          "agentDeck",
          mode === "send-and-resume" ? "reply.resumedNotice" : "reply.recordedNotice",
        ),
        3_500,
      );
    }
    if (item.sourcePath) {
      this.#triPane?.notifyJournalMutated(item.sourcePath, item.lineNumber);
    }
    await this.#refreshV2Journal();
  }

  async #moveKanbanCardStatus(card: KanbanCardModel, nextStatus: V2TaskStatus): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const outcome = card.isMirror && card.mirrorCard
      ? await syncMirrorCardStatus(this.#v2Queue, this.#v2TextPort, card.mirrorCard, nextStatus)
      : await updateTaskStatus(
          this.#v2Queue,
          this.#v2TextPort,
          card.sourcePath,
          {
            ...(card.blockId ? { blockId: card.blockId } : {}),
            ...(card.lineNumber !== undefined ? { lineNumber: card.lineNumber } : {}),
            ...(!card.blockId && card.rawLine !== undefined ? { expectedLineText: card.rawLine } : {}),
          },
          nextStatus,
        );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    this.#triPane?.notifyJournalMutated(card.sourcePath, card.lineNumber);
    await this.#refreshV2Journal();
  }

  async #quickAddKanbanChild(
    parentNode: JournalTaskNode,
    title: string,
    provider?: AgentProviderId,
  ): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const outcome = await appendKanbanChild(
      this.#v2Queue,
      this.#v2TextPort,
      parentNode.path,
      {
        ...(parentNode.blockId ? { blockId: parentNode.blockId } : {}),
        lineNumber: parentNode.lineNumber,
        ...(!parentNode.blockId ? { expectedLineText: parentNode.rawFirstLine } : {}),
      },
      title,
      provider,
    );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    this.#triPane?.notifyJournalMutated(parentNode.path, parentNode.lineNumber);
    await this.#refreshV2Journal();
  }

  async #reassignKanbanCardAgent(
    card: KanbanCardModel,
    nextProvider: AgentProviderId | undefined,
  ): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort) return;
    const outcome = await reassignKanbanCardAgent(
      this.#v2Queue,
      this.#v2TextPort,
      card.sourcePath,
      {
        ...(card.blockId ? { blockId: card.blockId } : {}),
        ...(card.lineNumber !== undefined ? { lineNumber: card.lineNumber } : {}),
        ...(!card.blockId && card.rawLine !== undefined ? { expectedLineText: card.rawLine } : {}),
      },
      nextProvider,
    );
    if (!outcome.ok) {
      new Notice(this.#requireMessages().t("planner", "v2.noticeWriteConflict"), 5_000);
      return;
    }
    this.#triPane?.notifyJournalMutated(card.sourcePath, card.lineNumber);
    await this.#refreshV2Journal();
  }

  async #bulkUpdateKanbanCards(
    cards: readonly KanbanCardModel[],
    nextStatus: V2TaskStatus,
  ): Promise<void> {
    let skippedMirrors = 0;
    for (const card of cards) {
      if (card.isMirror) {
        skippedMirrors += 1;
        continue;
      }
      await this.#moveKanbanCardStatus(card, nextStatus);
    }
    if (skippedMirrors > 0) {
      new Notice(
        this.#kanbanMessages().t("kanban", "kanban.bulkDoneMirrorsSkipped", {
          count: skippedMirrors,
        }),
        4_500,
      );
    }
  }

  async #dispatchActiveCursorTaskCommand(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file) return;
    const lineNumber = view.editor.getCursor().line;
    const lineText = view.editor.getLine(lineNumber);
    const parsed = parseV2ListLine(lineText);
    await this.#openDispatchModalForTask({
      path: view.file.path,
      lineNumber,
      title: parsed?.title ?? lineText.trim(),
      ...(parsed?.blockId ? { blockId: parsed.blockId } : {}),
    });
  }

  async #toggleActiveBlockKanbanCommand(): Promise<void> {
    if (!this.#kanbanStateStore) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file) return;
    const cursorLine = view.editor.getCursor().line;
    const doc = parseJournalDocument(view.file.path, view.editor.getValue());
    const parents = extractKanbanParentNodes(doc);
    const match =
      parents.find((p) => cursorLine >= p.lineNumber && cursorLine <= p.endLineNumber)
      ?? parents[0];
    if (!match) return;
    const key = KanbanBoardStateStore.keyFor(view.file.path, match);
    this.#kanbanStateStore.toggleExpanded(key);
  }

  async #loadStoredMemories(): Promise<readonly MemoryEntry[]> {
    const folder = this.#v2Settings?.settings.memoryFolder ?? "记忆";
    const lookup = this.#vaultNoteLookup();
    if (!lookup.listNotesInFolder) return Object.freeze([]);
    const files = await lookup.listNotesInFolder(folder);
    const parsed = files
      .filter((f) => !isPrivateNote(f.path, f.content))
      .map((f) => parseMemoryNoteMarkdown(f.path, f.content))
      .filter((m): m is MemoryEntry => m !== undefined);
    return Object.freeze(parsed);
  }

  async #runDreamingReviewCommand(): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort || !this.#v2Settings || !this.#clock) return;
    const folder = this.#v2Settings.settings.memoryFolder;
    const existing = await this.#loadStoredMemories();
    const todayPath = this.#primaryPath();
    const sourceNotes: Array<{ path: string; date: string; content: string }> = [];
    if (todayPath) {
      const content = await this.#v2TextPort.read(todayPath);
      if (content !== undefined) {
        const today = this.#effectiveTodayDate();
        const date = `${String(today.year).padStart(4, "0")}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
        sourceNotes.push({ path: todayPath, date, content });
      }
    }

    const distilled = distillMemoriesFromNotes(sourceNotes, {
      existingMemories: existing,
      memoryFolder: folder,
    });
    for (const candidate of distilled.candidates) {
      await saveMemoryNote(this.#v2Queue, this.#v2TextPort, candidate);
    }
    await ensureMemoryBaseFile(this.#v2Queue, this.#v2TextPort, folder);

    const pending = [
      ...existing.filter((m) => m.state === "待审阅"),
      ...distilled.candidates,
    ];
    if (pending.length === 0) {
      new Notice(this.#insightsMessages().t("insights", "dreaming.noticeEmpty"), 4_000);
      return;
    }

    const modal = new MemoryReviewModal(this.app, {
      items: pending,
      locale: this.#requireMessages().locale,
      onDecision: async (entry, decision) => {
        if (!this.#v2Queue || !this.#v2TextPort) return;
        await applyMemoryReviewDecision(this.#v2Queue, this.#v2TextPort, entry, decision, {
          memoryFolder: folder,
        });
        this.#triPane?.notifyJournalMutated(entry.path);
      },
      onJumpToSource: async (sourceLink) => {
        const stripped = sourceLink.replace(/^\[\[|\]\]$/g, "").split("|")[0] ?? "";
        const [notePart, fragmentPart] = stripped.split("#");
        const cleaned = (notePart ?? "").trim();
        if (!cleaned) return;
        const note = await this.#vaultNoteLookup().readNoteByLink(cleaned);
        if (!note) return;
        const blockId = fragmentPart?.startsWith("^") ? fragmentPart.slice(1).trim() : undefined;
        await this.#jumpToNoteBlock(note.path, blockId);
      },
      onComplete: () => {
        new Notice(this.#insightsMessages().t("insights", "dreaming.noticeCompleted"), 4_000);
        void this.#refreshV2Journal();
      },
    });
    modal.open();
  }

  async #runMemoryHealthCommand(): Promise<void> {
    const memories = await this.#loadStoredMemories();
    const existingPaths = new Set(this.app.vault.getMarkdownFiles().map((f) => f.path));
    const report = runMemoryHealthCheck(memories, existingPaths);
    const modal = new MemoryHealthModal(this.app, {
      report,
      locale: this.#requireMessages().locale,
      onOpenMemory: async (path) => {
        await this.#triPane?.navigateToJournalLine(path, 0);
      },
    });
    modal.open();
  }

  async #copyTextToClipboard(text: string, successNotice: string): Promise<void> {
    try {
      const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (clip && typeof clip.writeText === "function") {
        await clip.writeText(text);
        new Notice(successNotice, 4_000);
        return;
      }
    } catch {
      // fallback notice below
    }
    new Notice(successNotice, 4_000);
  }

  async #copyCollaborationBriefCommand(): Promise<void> {
    const sessions = this.#agentDeckRuntime?.snapshot.allSessions ?? [];
    const settings = this.#v2Settings?.settings;
    const cutoff = settings ? this.#resolveEffectiveScheduleConfig() : undefined;
    const locale = this.#requireMessages().locale;
    const report = buildCollaborationDashboard(sessions, {
      preset: "30d",
      nowEpochMs: this.#requireClock().now(),
      ...(cutoff ? { dayCutoffHour: cutoff.cutoffHour } : {}),
      locale,
      ...(settings?.projectAttributionOverrides
        ? { projectAttributionOverrides: settings.projectAttributionOverrides }
        : {}),
    });
    const brief = formatCollaborationBrief(report, locale);
    await this.#copyTextToClipboard(
      brief,
      this.#insightsMessages().t("insights", "dashboard.noticeCopied30dBrief"),
    );
  }

  async #overrideProjectAttribution(
    sessionOrWorkspaceKey: string,
    newProjectName: string,
  ): Promise<void> {
    if (!this.#v2Settings) return;
    const next = {
      ...(this.#v2Settings.settings.projectAttributionOverrides ?? {}),
      [sessionOrWorkspaceKey]: newProjectName,
    };
    await this.#v2Settings.update({ projectAttributionOverrides: next });
    this.#emitV2();
  }

  async #runSecurityReplayCommand(windowDays: 7 | 30): Promise<void> {
    if (!this.#v2Queue || !this.#v2TextPort || !this.#v2Settings) return;
    const auditPath = this.#v2Settings.settings.securityAuditNotePath;
    const existing = await this.#v2TextPort.read(auditPath);
    const allowlist = existing ? parseAllowlistFromMarkdown(existing) : [];
    const sessions = this.#agentDeckRuntime?.snapshot.allSessions ?? [];
    const summary = replaySecurityAudit(sessions, {
      windowDays,
      nowEpochMs: this.#requireClock().now(),
      allowlist,
    });
    const result = await writeSecurityAuditReport(
      this.#v2Queue,
      this.#v2TextPort,
      auditPath,
      summary,
      this.#requireMessages().locale,
    );
    await this.#guardrailEnforcer?.recomputeAllowlistCache();
    const insightMsg = this.#insightsMessages();
    new Notice(
      result.ok
        ? insightMsg.t("insights", "security.auditWritten", {
            path: auditPath,
            sessions: summary.scannedSessions,
            calls: summary.replayedToolCalls,
          })
        : insightMsg.t("insights", "security.auditFailed", { path: auditPath }),
      5_000,
    );
  }

  async #recomputeGuardrailCacheCommand(): Promise<void> {
    if (!this.#guardrailEnforcer) return;
    const rules = await this.#guardrailEnforcer.recomputeAllowlistCache();
    new Notice(
      this.#insightsMessages().t("insights", "security.guardrailsReloaded", { count: rules.length }),
      4_000,
    );
  }

  #toggleStatusPopoverCommand(): void {
    if (!this.#statusPopover) return;
    if (this.#statusPopover.isOpen() && this.#statusPopover.isPinned()) {
      this.#statusPopover.setPinned(false);
      this.#statusPopover.setOpen(false);
      return;
    }
    this.#statusPopover.setPinned(true);
  }

  async #shutdown(): Promise<void> {
    this.#clearPomodoroTimer();
    this.#activeHighlightDispose?.();
    this.#activeHighlightDispose = undefined;
    for (const unsub of this.#triPaneUnsubs.splice(0)) unsub();
    this.#triPane?.dispose();
    this.#triPane = undefined;
    this.#replyWatcher?.dispose();
    this.#replyWatcher = undefined;
    this.#lastActiveReplyPath = undefined;
    this.#squadOrchestrator?.dispose();
    this.#squadOrchestrator = undefined;
    this.#acpDispatcher?.dispose();
    this.#acpDispatcher = undefined;
    this.#guardrailEnforcer?.clearCache();
    this.#guardrailEnforcer = undefined;
    this.#menubarBridge?.dispose();
    this.#menubarBridge = undefined;
    this.#statusPopoverLocaleUnsub?.();
    this.#statusPopoverLocaleUnsub = undefined;
    this.#statusPopover?.destroy();
    this.#statusPopover = undefined;
    this.#kanbanStateStore?.clear();
    this.#kanbanStateStore = undefined;
    this.#recordViewStateStore?.clear();
    this.#recordViewStateStore = undefined;
    this.#agentDeckUnsubscribe?.();
    this.#agentDeckUnsubscribe = undefined;
    this.#agentDeckRuntime?.dispose();
    this.#agentDeckRuntime = undefined;
    this.#hostPort = undefined;
    this.#v2Commands?.stop();
    this.#v2Commands = undefined;
    this.#v2Listeners.clear();
    this.#v2JournalDoc = undefined;
    this.#v2SettingsUnsub?.();
    this.#v2SettingsUnsub = undefined;
    this.#resolvedMirrorsCache.clear();
    this.#mirrorHydratingKeys.clear();
    this.#v2HistoricalJournalCache.clear();
    this.#v2HistoricalJournalLoading.clear();
    clearJournalParseCache();
    this.#lastEditedCursorLine = undefined;
    this.#v2Settings?.dispose();
    this.#v2Settings = undefined;
    this.#v2Queue = undefined;
    this.#v2TextPort = undefined;
    const application = this.#execution ?? this.#suspendedExecution;
    this.#execution = undefined;
    this.#suspendedExecution = undefined;
    this.#executionUnsubscribe?.();
    this.#executionUnsubscribe = undefined;
    const failures: unknown[] = [];
    try {
      await application?.stop();
    } catch (error) {
      failures.push(error);
    }
    this.#planConnection?.disconnect();
    this.#planConnection = undefined;
    this.#planListeners.clear();
    this.#recentListeners.clear();
    this.#historyUnsubscribe?.();
    this.#historyUnsubscribe = undefined;
    this.#reviewCoordinator?.dispose();
    this.#reviewCoordinator = undefined;
    this.#historyIndex = undefined;
    this.#workspaceIndex?.dispose();
    this.#workspaceIndex = undefined;
    try {
      await this.#projectionRuntime?.stop();
    } catch (error) {
      failures.push(error);
    }
    this.#projectionRuntime = undefined;
    this.#sourceNavigator?.dispose();
    this.#sourceNavigator = undefined;
    this.#textAccess?.dispose();
    this.#textAccess = undefined;
    if (failures.length > 0) throw new AggregateError(failures, "Spiral Day shutdown failed");
  }

  #requireAtomicAccess(): AtomicTextAccess {
    if (!this.#atomicAccess) throw new Error("Atomic source access is unavailable");
    return this.#atomicAccess;
  }

  #requirePluginData(): PluginDataStore {
    if (!this.#pluginData) throw new Error("Plugin data is unavailable");
    return this.#pluginData;
  }

  #requireClock(): RealSystemClock {
    if (!this.#clock) throw new Error("System clock is unavailable");
    return this.#clock;
  }

  #configureLocalTimeResolver(timeZone: string): boolean {
    const next = createZonedLocalTimeResolver(timeZone);
    if (this.#localTimeResolver?.timeZone === next.timeZone) return false;
    this.#localTimeResolver = next;
    this.#workspaceIndex?.setClockParsing({ resolveLocalTime: next.resolve });
    return true;
  }

  #requireLocalTimeResolver(): ZonedLocalTimeResolver {
    if (!this.#localTimeResolver) throw new Error("Local time resolver is unavailable");
    return this.#localTimeResolver;
  }

  #requireWorkspaceIndex(): WorkspaceIndex {
    if (!this.#workspaceIndex) throw new Error("Workspace index is unavailable");
    return this.#workspaceIndex;
  }

  #requireProjectionRuntime(): NautilusProjectionRuntime {
    if (!this.#projectionRuntime) throw new Error("Projection runtime is unavailable");
    return this.#projectionRuntime;
  }

  #requireReview(): ReviewCoordinator {
    if (!this.#reviewCoordinator) throw new Error("Review runtime is unavailable");
    return this.#reviewCoordinator;
  }

  #requireReviewPort(): ReviewEntryPort {
    if (!this.#reviewPort) throw new Error("Review entry is unavailable");
    return this.#reviewPort;
  }

  #requireMessages(): ExecutionMessages {
    if (!this.#messages) throw new Error("Messages are unavailable");
    return this.#messages;
  }

  #requireNavigator(): ObsidianSourceNavigator {
    if (!this.#sourceNavigator) throw new Error("Source navigation is unavailable");
    return this.#sourceNavigator;
  }

  #requireExecution(): ExecutionApplication {
    if (!this.#execution) throw new Error("Execution is not enabled");
    return this.#execution;
  }
}
