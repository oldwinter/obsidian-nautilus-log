import { validateCustomAcpConfig } from "../agent-deck/collectors/acp-collector";
import { normalizePrimaryAgents } from "../agent-deck/collectors/builtin-registry";
import { normalizeProviderId } from "../core/grammar-v2";
import type {
  AgentProviderId,
  ArchiveInsertOrder,
  CustomAcpProviderEntry,
  OrganizeGroupMode,
  RecordViewMode,
  SchedulePresetId,
  SessionLinkClickAction,
  TimingWriteStyle,
  V2Settings,
} from "../core/v2-types";

export const DEFAULT_V2_SETTINGS: Readonly<V2Settings> = Object.freeze({
  schemaVersion: 1,
  journalModeEnabled: true,
  schedulePreset: "custom",
  customStartHour: 8,
  customEndHour: 23,
  dayCutoffHour: 4,
  defaultPomodoroMinutes: 25,
  pomodoroChimeEnabled: true,
  timingWriteStyle: "child-block",
  archiveNotePath: "AI 任务归档.md",
  archiveInsertOrder: "top",
  notifyOnWaiting: true,
  notifyOnReview: true,
  sessionLinkClickAction: "deck",
  defaultOrganizeGroupMode: "status",
  agentDeckEnabled: true,
  passiveAutoLogEnabled: false,
  primaryAgents: Object.freeze(["claude", "codex"] as const),
  customAcpProviders: Object.freeze([]),
  maxInlineReplyChars: 1_200,
  longReplyFolder: "Agent Deck/长回复",
  unboundInsertHeading: "### 正在做",
  historyWindowDays: 7,
  defaultRecordView: "outline",
  recordVerbosity: "standard",
  dreamingEnabled: false,
  memoryFolder: "记忆",
  securityAuditNotePath: "Agent Deck/安全审计.md",
  menuBarBridgeEnabled: false,
  dispatchTimeoutMs: 900_000,
  projectAttributionOverrides: Object.freeze({}),
});

const SCHEDULE_PRESETS = new Set<SchedulePresetId>(["early-bird", "standard", "night-owl", "custom"]);
const TIMING_STYLES = new Set<TimingWriteStyle>(["child-block", "inline-prefix"]);
const RECORD_VIEWS = new Set<RecordViewMode>(["outline", "table", "cards", "timeline"]);
const VERBOSITIES = new Set<V2Settings["recordVerbosity"]>(["concise", "standard", "detailed"]);
const ARCHIVE_INSERT_ORDERS = new Set<ArchiveInsertOrder>(["top", "bottom"]);
const SESSION_LINK_CLICK_ACTIONS = new Set<SessionLinkClickAction>(["deck", "terminal-resume", "ask"]);
const ORGANIZE_GROUP_MODES = new Set<OrganizeGroupMode>(["status", "status-detailed", "rounds"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBool(
  record: Record<string, unknown>,
  key: keyof V2Settings,
  fallback: boolean,
  markRepaired: () => void,
): boolean {
  const value = record[key];
  if (typeof value === "boolean") return value;
  if (value !== undefined) markRepaired();
  return fallback;
}

function readIntRange(
  record: Record<string, unknown>,
  key: keyof V2Settings,
  min: number,
  max: number,
  fallback: number,
  markRepaired: () => void,
): number {
  const value = record[key];
  if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  if (value !== undefined) markRepaired();
  return fallback;
}

function readNonEmptyString(
  record: Record<string, unknown>,
  key: keyof V2Settings,
  fallback: string,
  markRepaired: () => void,
): string {
  const value = record[key];
  if (typeof value === "string" && value.trim().length > 0 && !value.includes("\0")) {
    return value.trim();
  }
  if (value !== undefined) markRepaired();
  return fallback;
}

function readEnum<T extends string>(
  record: Record<string, unknown>,
  key: keyof V2Settings,
  allowed: ReadonlySet<T>,
  fallback: T,
  markRepaired: () => void,
): T {
  const value = record[key];
  if (typeof value === "string" && allowed.has(value as T)) return value as T;
  if (value !== undefined) markRepaired();
  return fallback;
}

export interface V2SettingsValidationResult {
  readonly settings: V2Settings;
  readonly repaired: boolean;
}

/**
 * Total validator/repairer for V2Settings. Never throws on missing or malformed persisted state.
 */
export function validateV2Settings(raw: unknown): V2SettingsValidationResult {
  if (raw === undefined || raw === null) {
    return Object.freeze({ settings: DEFAULT_V2_SETTINGS, repaired: false });
  }
  if (!isRecord(raw)) {
    return Object.freeze({ settings: DEFAULT_V2_SETTINGS, repaired: true });
  }

  let repaired = false;
  const markRepaired = (): void => {
    repaired = true;
  };

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) markRepaired();

  const customStartHour = readIntRange(
    raw,
    "customStartHour",
    0,
    22,
    DEFAULT_V2_SETTINGS.customStartHour,
    markRepaired,
  );
  let customEndHour = readIntRange(
    raw,
    "customEndHour",
    1,
    28,
    DEFAULT_V2_SETTINGS.customEndHour,
    markRepaired,
  );
  if (customEndHour <= customStartHour) {
    customEndHour = Math.min(28, customStartHour + 1);
    markRepaired();
  }

  let primaryAgents: readonly AgentProviderId[] = DEFAULT_V2_SETTINGS.primaryAgents;
  if (raw.primaryAgents !== undefined) {
    if (Array.isArray(raw.primaryAgents)) {
      const normalized = normalizePrimaryAgents(
        raw.primaryAgents
          .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
          .map((entry) => normalizeProviderId(entry)),
      );
      if (normalized.length !== raw.primaryAgents.length) markRepaired();
      primaryAgents = normalized;
    } else {
      markRepaired();
    }
  }

  let customAcpProviders: readonly CustomAcpProviderEntry[] = DEFAULT_V2_SETTINGS.customAcpProviders;
  if (raw.customAcpProviders !== undefined) {
    if (Array.isArray(raw.customAcpProviders)) {
      const valid: CustomAcpProviderEntry[] = [];
      const seen = new Set<string>();
      for (const item of raw.customAcpProviders) {
        const parsed = validateCustomAcpConfig(item);
        if (!parsed || seen.has(parsed.id)) {
          markRepaired();
          continue;
        }
        seen.add(parsed.id);
        valid.push(parsed);
      }
      customAcpProviders = Object.freeze(valid);
    } else {
      markRepaired();
    }
  }

  let historyWindowDays: 7 | 30 | 120 = DEFAULT_V2_SETTINGS.historyWindowDays;
  if (raw.historyWindowDays !== undefined) {
    if (raw.historyWindowDays === 7 || raw.historyWindowDays === 30 || raw.historyWindowDays === 120) {
      historyWindowDays = raw.historyWindowDays;
    } else {
      markRepaired();
    }
  }

  let projectAttributionOverrides: Readonly<Record<string, string>> =
    DEFAULT_V2_SETTINGS.projectAttributionOverrides ?? Object.freeze({});
  if (raw.projectAttributionOverrides !== undefined) {
    if (isRecord(raw.projectAttributionOverrides)) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.projectAttributionOverrides)) {
        if (typeof v === "string" && k.trim().length > 0 && v.trim().length > 0 && !v.includes("\0")) {
          cleaned[k.trim()] = v.trim();
        } else {
          markRepaired();
        }
      }
      projectAttributionOverrides = Object.freeze(cleaned);
    } else {
      markRepaired();
    }
  }

  const settings: V2Settings = Object.freeze({
    schemaVersion: 1,
    journalModeEnabled: readBool(raw, "journalModeEnabled", DEFAULT_V2_SETTINGS.journalModeEnabled, markRepaired),
    schedulePreset: readEnum(raw, "schedulePreset", SCHEDULE_PRESETS, DEFAULT_V2_SETTINGS.schedulePreset, markRepaired),
    customStartHour,
    customEndHour,
    dayCutoffHour: readIntRange(raw, "dayCutoffHour", 0, 12, DEFAULT_V2_SETTINGS.dayCutoffHour, markRepaired),
    defaultPomodoroMinutes: readIntRange(
      raw,
      "defaultPomodoroMinutes",
      1,
      180,
      DEFAULT_V2_SETTINGS.defaultPomodoroMinutes,
      markRepaired,
    ),
    pomodoroChimeEnabled: readBool(raw, "pomodoroChimeEnabled", DEFAULT_V2_SETTINGS.pomodoroChimeEnabled, markRepaired),
    timingWriteStyle: readEnum(
      raw,
      "timingWriteStyle",
      TIMING_STYLES,
      DEFAULT_V2_SETTINGS.timingWriteStyle,
      markRepaired,
    ),
    archiveNotePath: readNonEmptyString(raw, "archiveNotePath", DEFAULT_V2_SETTINGS.archiveNotePath, markRepaired),
    archiveInsertOrder: readEnum(
      raw,
      "archiveInsertOrder",
      ARCHIVE_INSERT_ORDERS,
      DEFAULT_V2_SETTINGS.archiveInsertOrder,
      markRepaired,
    ),
    notifyOnWaiting: readBool(raw, "notifyOnWaiting", DEFAULT_V2_SETTINGS.notifyOnWaiting, markRepaired),
    notifyOnReview: readBool(raw, "notifyOnReview", DEFAULT_V2_SETTINGS.notifyOnReview, markRepaired),
    sessionLinkClickAction: readEnum(
      raw,
      "sessionLinkClickAction",
      SESSION_LINK_CLICK_ACTIONS,
      DEFAULT_V2_SETTINGS.sessionLinkClickAction,
      markRepaired,
    ),
    defaultOrganizeGroupMode: readEnum(
      raw,
      "defaultOrganizeGroupMode",
      ORGANIZE_GROUP_MODES,
      DEFAULT_V2_SETTINGS.defaultOrganizeGroupMode,
      markRepaired,
    ),
    agentDeckEnabled: readBool(raw, "agentDeckEnabled", DEFAULT_V2_SETTINGS.agentDeckEnabled, markRepaired),
    passiveAutoLogEnabled: readBool(raw, "passiveAutoLogEnabled", DEFAULT_V2_SETTINGS.passiveAutoLogEnabled, markRepaired),
    primaryAgents,
    customAcpProviders,
    maxInlineReplyChars: readIntRange(
      raw,
      "maxInlineReplyChars",
      200,
      20_000,
      DEFAULT_V2_SETTINGS.maxInlineReplyChars,
      markRepaired,
    ),
    longReplyFolder: readNonEmptyString(raw, "longReplyFolder", DEFAULT_V2_SETTINGS.longReplyFolder, markRepaired),
    unboundInsertHeading: readNonEmptyString(
      raw,
      "unboundInsertHeading",
      DEFAULT_V2_SETTINGS.unboundInsertHeading,
      markRepaired,
    ),
    historyWindowDays,
    defaultRecordView: readEnum(raw, "defaultRecordView", RECORD_VIEWS, DEFAULT_V2_SETTINGS.defaultRecordView, markRepaired),
    recordVerbosity: readEnum(raw, "recordVerbosity", VERBOSITIES, DEFAULT_V2_SETTINGS.recordVerbosity, markRepaired),
    dreamingEnabled: readBool(raw, "dreamingEnabled", DEFAULT_V2_SETTINGS.dreamingEnabled, markRepaired),
    memoryFolder: readNonEmptyString(raw, "memoryFolder", DEFAULT_V2_SETTINGS.memoryFolder, markRepaired),
    securityAuditNotePath: readNonEmptyString(
      raw,
      "securityAuditNotePath",
      DEFAULT_V2_SETTINGS.securityAuditNotePath,
      markRepaired,
    ),
    menuBarBridgeEnabled: readBool(raw, "menuBarBridgeEnabled", DEFAULT_V2_SETTINGS.menuBarBridgeEnabled, markRepaired),
    dispatchTimeoutMs: readIntRange(
      raw,
      "dispatchTimeoutMs",
      5_000,
      7_200_000,
      DEFAULT_V2_SETTINGS.dispatchTimeoutMs ?? 900_000,
      markRepaired,
    ),
    projectAttributionOverrides,
  });

  return Object.freeze({ settings, repaired });
}

export type V2SettingsListener = (settings: V2Settings) => void;

export class V2SettingsStore {
  #settings: V2Settings;
  readonly #listeners = new Set<V2SettingsListener>();
  readonly #persist?: (settings: V2Settings) => Promise<void>;
  #saveTail: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(
    initial?: unknown,
    persist?: (settings: V2Settings) => Promise<void>,
  ) {
    this.#settings = validateV2Settings(initial).settings;
    if (persist) this.#persist = persist;
  }

  get settings(): V2Settings {
    return this.#settings;
  }

  subscribe(listener: V2SettingsListener): () => void {
    if (this.#disposed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  update(patch: Partial<V2Settings>): Promise<V2Settings> {
    const operation = this.#saveTail.catch(() => undefined).then(async () => {
      if (this.#disposed) return this.#settings;
      const validated = validateV2Settings({ ...this.#settings, ...patch }).settings;
      if (this.#persist) await this.#persist(validated);
      if (this.#disposed) return this.#settings;
      this.#settings = validated;
      for (const listener of [...this.#listeners]) listener(validated);
      return validated;
    });
    this.#saveTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  dispose(): void {
    this.#disposed = true;
    this.#listeners.clear();
  }
}
