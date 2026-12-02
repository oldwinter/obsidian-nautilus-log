export const SUPPORTED_LOCALES = ["en", "zh-CN"] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export type PlannerLimitKind =
  | "active-note-bytes"
  | "list-depth"
  | "plan-item-bytes"
  | "plan-items"
  | "plan-region-bytes";
export type MessageFunction<Parameters extends object | void = object> = [Parameters] extends [void]
  ? () => string
  : (parameters: Readonly<Extract<Parameters, object>>) => string;
export type MessageValue = string | ((...arguments_: never[]) => string);

export type SharedCatalog = Readonly<{
  "action.close": string;
  "action.refresh": string;
  "state.completed": string;
  "state.conflict": string;
  "state.current": string;
  "state.urgent": string;
  "status.error": string;
  "status.hidden": string;
  "status.loading": string;
  "status.missing": string;
  "status.overLimit": string;
  "status.stale": string;
  "status.unavailable": string;
  "unit.duration": MessageFunction<{ minutes: number }>;
  "unit.itemCount": MessageFunction<{ count: number }>;
}>;

export type PlannerCatalog = Readonly<{
  "announcement.collapsed": string;
  "announcement.completedHidden": string;
  "announcement.completedShown": string;
  "announcement.debugOff": string;
  "announcement.debugOn": string;
  "announcement.expanded": string;
  "announcement.openNoteFailed": string;
  "announcement.playbackFinished": string;
  "announcement.playbackStarted": string;
  "announcement.progressCompleted": MessageFunction<{ title: string }>;
  "announcement.progressConflict": MessageFunction<{ title: string }>;
  "announcement.progressCleared": MessageFunction<{ title: string }>;
  "announcement.progressPending": MessageFunction<{ title: string }>;
  "announcement.progressRequested": MessageFunction<{ title: string; percent: number }>;
  "announcement.progressReopened": MessageFunction<{ title: string }>;
  "announcement.refreshRequested": string;
  "announcement.summaryCopied": string;
  "announcement.summaryCopyFailed": string;
  "control.collapse": string;
  "control.copySummary": string;
  "control.debugDisable": string;
  "control.debugEnable": string;
  "control.expand": string;
  "control.hideCompleted": string;
  "control.openNote": string;
  "control.play": string;
  "control.playbackRunning": string;
  "control.refresh": string;
  "control.showCompleted": string;
  "debug.geometry": MessageFunction<{
    centerX: number;
    centerY: number;
    width: number;
    height: number;
    innerRadius: number;
    outerRadius: number;
    bandWidth: number;
    minute: number;
  }>;
  "disclosure.overflow": MessageFunction<{ count: number; duration: string }>;
  "disclosure.overview": string;
  "disclosure.schedule": MessageFunction<{ count: number }>;
  "disclosure.warnings": MessageFunction<{ count: number }>;
  "item.accessibleName": MessageFunction<{
    kind: string;
    title: string;
    start: string;
    end: string;
    duration: string;
    states: string;
  }>;
  "item.availableName": MessageFunction<{
    start: string;
    end: string;
    duration: string;
    states: string;
  }>;
  "item.availableSlot": string;
  "item.fixedEvent": string;
  "item.task": string;
  "item.urgentTask": string;
  "legend.event": string;
  "legend.task": string;
  "legend.urgent": string;
  "metric.availableTime": string;
  "metric.fixedTime": string;
  "metric.flexibleTime": string;
  "metric.scheduledTime": string;
  "status.errorDetail": string;
  "status.hiddenDetail": string;
  "status.loadingDetail": string;
  "status.missingDetail": string;
  "status.missingStepNote": string;
  "status.missingStepMarkers": string;
  "status.missingStepItems": string;
  "status.missingStepRefresh": string;
  "status.missingCopyMarkers": string;
  "status.missingCopied": string;
  "status.missingCopyFailed": string;
  "status.missingInsert": string;
  "status.missingInserted": string;
  "status.missingInsertFailed": string;
  "status.missingAlreadyPresent": string;
  "status.missingInsertBlocked": string;
  "status.missingInvalidPath": string;
  "status.missingFolderConflict": string;
  "status.missingNextSurfaces": string;
  "status.emptyPlan": string;
  "status.emptyCopySample": string;
  "status.emptyCopied": string;
  "status.emptyCopyFailed": string;
  "ribbon.openPlanner": string;
  "status.overLimitDetail": MessageFunction<{ actual: number; kind: PlannerLimitKind; limit: number }>;
  "status.overLimitUnknownDetail": MessageFunction<{ actual: number; limit: number }>;
  "status.staleDetail": string;
  "status.unavailableDetail": string;
  "summary.empty": string;
  "summary.schedule": string;
  "summary.unscheduled": string;
  "surface.name": string;
  "tooltip.item": MessageFunction<{
    kind: string;
    title: string;
    start: string;
    end: string;
    duration: string;
  }>;
  "warning.emptyPlanItem": string;
  "warning.invalidTimeRange": string;
  "warning.itemFallback": MessageFunction<{ index: number }>;
  "warning.planRegionDuplicate": string;
  "warning.planRegionNested": string;
  "warning.planRegionUnclosed": string;
  "warning.planVersionUnsupported": string;
  "warning.sameTime": string;
  "warning.overnightTruncated": string;
  "warning.plan": string;
  "v2.cmdArchiveCompletedAi": string;
  "v2.cmdConfirmReviewTask": string;
  "v2.cmdCopyCollaborationBrief": string;
  "v2.cmdDispatchActiveTask": string;
  "v2.cmdDreamingReview": string;
  "v2.cmdMemoryHealth": string;
  "v2.cmdOpenAgentDeck": string;
  "v2.cmdOpenDashboard": string;
  "v2.cmdOpenWorkbench": string;
  "v2.cmdOrganizeLayout": string;
  "v2.cmdRecomputeGuardrailCache": string;
  "v2.cmdScanAgentSessions": string;
  "v2.cmdSecurityReplay30d": string;
  "v2.cmdSecurityReplay7d": string;
  "v2.cmdToggleFractalKanban": string;
  "v2.cmdTogglePassiveAutoLog": string;
  "v2.cmdTogglePomodoro": string;
  "v2.cmdToggleStatusPopover": string;
  "v2.collabSummary": MessageFunction<{ duration: string; tokens: string }>;
  "v2.footerBias": MessageFunction<{ sign: string; duration: string }>;
  "v2.footerSummary": MessageFunction<{ done: number; total: number; bias: string }>;
  "v2.groupAiCollab": string;
  "v2.groupDone": string;
  "v2.groupFixed": string;
  "v2.groupMainline": string;
  "v2.groupNext": string;
  "v2.groupOverflow": string;
  "v2.mainlineEmpty": string;
  "v2.mainlineNext": MessageFunction<{ title: string }>;
  "v2.mainlineOverLimit": string;
  "v2.mainlineProgress": MessageFunction<{ done: number; total: number }>;
  "v2.menuClearPriority": string;
  "v2.menuSelectStatus": string;
  "v2.menuArchiveCompleted": string;
  "v2.menuPomo15": string;
  "v2.menuPomo25": string;
  "v2.menuPomoByEstimate": MessageFunction<{ minutes: number }>;
  "v2.menuPomoStop": string;
  "v2.menuPomodoro": string;
  "v2.menuPriority": string;
  "v2.menuStatus": string;
  "v2.noticeAgentScanComplete": MessageFunction<{ count: number }>;
  "v2.noticeArchiveNone": string;
  "v2.noticeArchived": MessageFunction<{ count: number; duration: string }>;
  "v2.noticeOrganizeUnchanged": string;
  "v2.noticeOrganized": MessageFunction<{ doing: number; todo: number; done: number }>;
  "v2.noticePassiveAutoLogOff": string;
  "v2.noticePassiveAutoLogOn": string;
  "v2.noticePomodoroCancelledShort": string;
  "v2.noticePomodoroPaused": string;
  "v2.noticePomodoroResumed": string;
  "v2.noticePomodoroStarted": MessageFunction<{ minutes: number }>;
  "v2.noticePomodoroStopped": MessageFunction<{ minutes: number }>;
  "v2.noticeReviewConfirmed": string;
  "v2.dateNext": string;
  "v2.datePrevious": string;
  "v2.dateToday": string;
  "v2.innerStatusLabel": MessageFunction<{ status: string }>;
  "v2.noticeReviewNotFound": string;
  "v2.noticeWriteConflict": string;
  "v2.playbackPause": string;
  "v2.playbackReplay": string;
  "v2.playbackResume": string;
  "v2.playbackScrub": string;
  "v2.playbackStop": string;
  "v2.pomoCustom": string;
  "v2.pomoCustomMinutes": string;
  "v2.pomoOverlapDetail": MessageFunction<{ titles: string }>;
  "v2.pomoOverlapWarning": MessageFunction<{ count: number }>;
  "v2.pomoPause": string;
  "v2.pomoResume": string;
  "v2.pomoStart": string;
  "v2.pomoStop": string;
  "v2.tokensUnavailable": string;
  "v2.trackDetail": string;
}>;

export type CoreMessageNamespaces = Readonly<{
  shared: SharedCatalog;
  planner: PlannerCatalog;
}>;

export interface LocaleNamespace<Catalog extends object> {
  readonly en: Catalog;
  readonly "zh-CN": Catalog;
}

export type NamespaceRegistration = Readonly<Record<string, LocaleNamespace<object>>>;

export type RegisteredNamespaces<Registration extends NamespaceRegistration> = Readonly<{
  [Namespace in keyof Registration]: Registration[Namespace] extends LocaleNamespace<infer Catalog>
    ? Catalog
    : never;
}>;

type SupportedMessageArguments<Arguments extends readonly unknown[]> =
  Exclude<Arguments["length"], 0 | 1> extends never ? Arguments : never;

export type MessageKey<Catalog> = Extract<{
  [Key in keyof Catalog]: Catalog[Key] extends string
    ? Key
    : Catalog[Key] extends (...arguments_: infer Arguments) => string
      ? SupportedMessageArguments<Arguments> extends never ? never : Key
      : never;
}[keyof Catalog], string>;

export type MessageArguments<Value> = Value extends (...args: infer Arguments) => string
  ? SupportedMessageArguments<Arguments>
  : readonly [];

export interface Messages<Namespaces extends object = CoreMessageNamespaces> {
  readonly locale: SupportedLocale;
  setLocale(locale: string): boolean;
  subscribe(listener: (locale: SupportedLocale) => void): () => void;
  t<Namespace extends keyof Namespaces, Key extends MessageKey<Namespaces[Namespace]>>(
    namespace: Namespace,
    key: Key,
    ...arguments_: MessageArguments<Namespaces[Namespace][Key]>
  ): string;
}

export function normalizeLocale(locale: string): SupportedLocale {
  const normalized = locale.trim().replaceAll("_", "-").toLowerCase();
  return normalized === "zh" || normalized.startsWith("zh-cn") || normalized.startsWith("zh-hans")
    ? "zh-CN"
    : "en";
}
