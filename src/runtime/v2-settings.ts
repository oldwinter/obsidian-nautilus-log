import type {
  RecordViewMode,
  SchedulePresetId,
  TimingWriteStyle,
  V2Settings,
} from "../core/v2-types";

export const DEFAULT_V2_SETTINGS: Readonly<V2Settings> = Object.freeze({
  schemaVersion: 1,
  journalModeEnabled: true,
  schedulePreset: "standard",
  customStartHour: 8,
  customEndHour: 23,
  dayCutoffHour: 4,
  defaultPomodoroMinutes: 25,
  pomodoroChimeEnabled: true,
  timingWriteStyle: "child-block",
  archiveNotePath: "AI 任务归档.md",
  agentDeckEnabled: true,
  passiveAutoLogEnabled: false,
  defaultRecordView: "outline",
  recordVerbosity: "standard",
  dreamingEnabled: false,
  memoryFolder: "记忆",
  securityAuditNotePath: "Agent 安全审计.md",
  menuBarBridgeEnabled: false,
});

const SCHEDULE_PRESETS = new Set<SchedulePresetId>(["early-bird", "standard", "night-owl", "custom"]);
const TIMING_STYLES = new Set<TimingWriteStyle>(["child-block", "inline-prefix"]);
const RECORD_VIEWS = new Set<RecordViewMode>(["outline", "table", "cards", "timeline"]);
const VERBOSITIES = new Set<V2Settings["recordVerbosity"]>(["concise", "standard", "detailed"]);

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
    agentDeckEnabled: readBool(raw, "agentDeckEnabled", DEFAULT_V2_SETTINGS.agentDeckEnabled, markRepaired),
    passiveAutoLogEnabled: readBool(raw, "passiveAutoLogEnabled", DEFAULT_V2_SETTINGS.passiveAutoLogEnabled, markRepaired),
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
  });

  return Object.freeze({ settings, repaired });
}

export type V2SettingsListener = (settings: V2Settings) => void;

export class V2SettingsStore {
  #settings: V2Settings;
  readonly #listeners = new Set<V2SettingsListener>();
  readonly #persist?: (settings: V2Settings) => Promise<void>;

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
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async update(patch: Partial<V2Settings>): Promise<V2Settings> {
    const validated = validateV2Settings({ ...this.#settings, ...patch }).settings;
    this.#settings = validated;
    if (this.#persist) await this.#persist(validated);
    for (const listener of [...this.#listeners]) listener(validated);
    return validated;
  }

  dispose(): void {
    this.#listeners.clear();
  }
}
