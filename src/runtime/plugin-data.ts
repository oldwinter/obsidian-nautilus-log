import type { V2Settings } from "../core/v2-types";
import { validateV2Settings } from "./v2-settings";

export const PLUGIN_DATA_SCHEMA_VERSION = 1 as const;

export type PluginLanguage = "en" | "zh";

export interface HostDailyNoteSeed {
  readonly folder?: string;
  readonly format?: string;
}

export interface HostPluginSeed {
  readonly hostLanguage?: string;
  readonly hostDailyNote?: HostDailyNoteSeed;
}

export function pluginLanguageFromHost(locale: string): PluginLanguage {
  const normalized = locale.trim().replaceAll("_", "-").toLowerCase();
  return normalized === "zh" || normalized.startsWith("zh-cn") || normalized.startsWith("zh-hans")
    ? "zh"
    : "en";
}

export interface PluginSettings {
  readonly language: PluginLanguage;
  readonly chartStartHour: 5 | 6 | 7 | 8;
  readonly chartEndHour: 18 | 19 | 20 | 21 | 22 | 23 | 24;
  readonly componentPrefix: string;
  readonly legendMaxLength: 14 | 16 | 18 | 20 | 22 | 24 | 26 | 28;
  readonly defaultDurationMinutes: 5 | 10 | 15 | 20 | 25 | 30 | 45 | 60;
  readonly urgentTrigger: string;
  readonly executionEnabled: boolean;
  readonly keepTimingFirst: boolean;
  readonly pomoThresholdMinutes: 15 | 20 | 25 | 30 | 45 | 50 | 60 | 90;
  readonly recentRetentionMinutes: number;
  readonly forgottenWarningMinutes: number;
  readonly dailyNoteFolder: string;
  readonly dailyNoteFormat: string;
}

export interface PluginDataDocument {
  readonly schemaVersion: typeof PLUGIN_DATA_SCHEMA_VERSION;
  readonly settings: PluginSettings;
  readonly taskPomoStartEpochMs: number | null;
  readonly standalonePomoStartEpochMs: number | null;
  readonly v2?: V2Settings;
}

export type PluginDataDiagnosticCode = "field-repaired" | "field-ignored";

export interface PluginDataDiagnostic {
  readonly code: PluginDataDiagnosticCode;
  readonly path: string;
  readonly reason: "missing" | "invalid" | "normalized" | "unknown" | "unsupported-schema";
}

export interface PluginDataValidation {
  readonly data: PluginDataDocument;
  readonly diagnostics: readonly PluginDataDiagnostic[];
}

export interface PluginDataSnapshot extends PluginDataValidation {
  readonly revision: number;
}

export interface PluginDataPort {
  load(): Promise<unknown>;
  save(data: PluginDataDocument): Promise<void>;
}

export type PluginDataUpdater = (current: PluginDataDocument) => PluginDataDocument;

const CHART_START_HOURS = Object.freeze([5, 6, 7, 8] as const);
const CHART_END_HOURS = Object.freeze([18, 19, 20, 21, 22, 23, 24] as const);
const LEGEND_MAX_LENGTHS = Object.freeze([14, 16, 18, 20, 22, 24, 26, 28] as const);
const DEFAULT_DURATIONS = Object.freeze([5, 10, 15, 20, 25, 30, 45, 60] as const);
const POMO_THRESHOLDS = Object.freeze([15, 20, 25, 30, 45, 50, 60, 90] as const);
const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;
const WINDOWS_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu;

function isPortablePathSegment(segment: string): boolean {
  return !/[ .]$/u.test(segment) && !WINDOWS_DEVICE_NAME.test(segment);
}

export const DEFAULT_PLUGIN_SETTINGS: Readonly<PluginSettings> = Object.freeze({
  language: "en",
  chartStartHour: 5,
  chartEndHour: 21,
  componentPrefix: "[[Nautilus Log]]",
  legendMaxLength: 22,
  defaultDurationMinutes: 15,
  urgentTrigger: "",
  executionEnabled: false,
  keepTimingFirst: true,
  pomoThresholdMinutes: 45,
  recentRetentionMinutes: 45,
  forgottenWarningMinutes: 120,
  dailyNoteFolder: "",
  dailyNoteFormat: "YYYY-MM-DD",
});

export const DEFAULT_PLUGIN_DATA: Readonly<PluginDataDocument> = Object.freeze({
  schemaVersion: PLUGIN_DATA_SCHEMA_VERSION,
  settings: DEFAULT_PLUGIN_SETTINGS,
  taskPomoStartEpochMs: null,
  standalonePomoStartEpochMs: null,
});

const DATA_FIELDS = new Set([
  "schemaVersion",
  "settings",
  "taskPomoStartEpochMs",
  "standalonePomoStartEpochMs",
  "v2",
]);
const SETTINGS_FIELDS = new Set(Object.keys(DEFAULT_PLUGIN_SETTINGS));

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbsentPluginData(value: unknown): boolean {
  return value === undefined || value === null;
}

function diagnostic(
  code: PluginDataDiagnosticCode,
  path: string,
  reason: PluginDataDiagnostic["reason"],
): PluginDataDiagnostic {
  return Object.freeze({ code, path, reason });
}

function addUnknownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  diagnostics: PluginDataDiagnostic[],
): void {
  for (const key of Object.keys(value).sort()) {
    if (!allowed.has(key)) {
      diagnostics.push(diagnostic("field-ignored", prefix ? `${prefix}.${key}` : key, "unknown"));
    }
  }
}

function acceptedChoice<T extends number>(
  value: unknown,
  choices: readonly T[],
): value is T {
  return typeof value === "number" && choices.some((choice) => choice === value);
}

function repaired<T>(
  value: unknown,
  fallback: T,
  path: string,
  diagnostics: PluginDataDiagnostic[],
  accept: (candidate: unknown) => candidate is T,
): T {
  if (value === undefined) {
    diagnostics.push(diagnostic("field-repaired", path, "missing"));
    return fallback;
  }
  if (!accept(value)) {
    diagnostics.push(diagnostic("field-repaired", path, "invalid"));
    return fallback;
  }
  return value;
}

function normalizeFolder(value: string): string | undefined {
  if (value.includes("\0")) return undefined;
  const slashFolder = value.replaceAll("\\", "/");
  if (slashFolder.startsWith("/") || /^[A-Za-z]:\//.test(slashFolder)) return undefined;
  const segments: string[] = [];
  for (const segment of slashFolder.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (
      segment === ".."
      || /[<>:"|?*\u0000-\u001f]/.test(segment)
      || !isPortablePathSegment(segment)
    ) return undefined;
    segments.push(segment);
  }
  return segments.join("/");
}

function validDailyNoteFormat(value: string): boolean {
  if (value.length === 0 || value !== value.trim() || value.includes("\\")) return false;

  const components = new Set<"year" | "month" | "day">();
  const parts: Array<{ readonly variable: boolean } | { readonly literal: string }> = [];
  const renderedParts: string[] = [];
  for (let offset = 0; offset < value.length;) {
    if (value[offset] === "[") {
      const close = value.indexOf("]", offset + 1);
      if (close < 0 || close === offset + 1) return false;
      const literal = value.slice(offset + 1, close);
      parts.push({ literal });
      renderedParts.push(literal);
      offset = close + 1;
      continue;
    }
    if (value[offset] === "]") return false;

    const token = (["YYYY", "MM", "DD", "M", "D"] as const)
      .find((candidate) => value.startsWith(candidate, offset));
    if (token) {
      const component = token === "YYYY" ? "year" : token.startsWith("M") ? "month" : "day";
      components.add(component);
      parts.push({ variable: token.length === 1 });
      renderedParts.push(component === "year" ? "2026" : component === "month" ? "08" : "28");
      offset += token.length;
      continue;
    }
    if (/[A-Za-z]/.test(value[offset]!)) return false;
    const previous = parts[parts.length - 1];
    if (previous && "literal" in previous) {
      parts[parts.length - 1] = { literal: previous.literal + value[offset]! };
    } else {
      parts.push({ literal: value[offset]! });
    }
    renderedParts.push(value[offset]!);
    offset += 1;
  }

  if (!["year", "month", "day"].every((component) => components.has(component as "year" | "month" | "day"))) {
    return false;
  }
  for (const [index, part] of parts.entries()) {
    if (!("variable" in part) || !part.variable) continue;
    const previous = parts[index - 1];
    const next = parts[index + 1];
    if (
      (previous && "variable" in previous)
      || (next && "variable" in next)
      || (previous && "literal" in previous && /[0-9]$/.test(previous.literal))
      || (next && "literal" in next && /^[0-9]/.test(next.literal))
    ) return false;
  }
  const rendered = renderedParts.join("");
  if (
    rendered.startsWith("/")
    || rendered.endsWith("/")
    || rendered.includes("//")
    || rendered.toLowerCase().endsWith(".md")
    || /[<>:"|?*\u0000-\u001f]/.test(rendered)
    || rendered.split("/").some((segment) => (
      segment === ""
      || segment === "."
      || segment === ".."
      || !isPortablePathSegment(segment)
    ))
  ) return false;
  return true;
}

export function acceptedDailyNoteFolder(value: string): string | undefined {
  return normalizeFolder(value);
}

export function acceptedDailyNoteFormat(value: string): string | undefined {
  const format = value.trim();
  return validDailyNoteFormat(format) ? format : undefined;
}

function validateSettings(
  value: unknown,
  diagnostics: PluginDataDiagnostic[],
): PluginSettings {
  const settings = isRecord(value) ? value : {};
  if (!isRecord(value)) {
    diagnostics.push(diagnostic("field-repaired", "settings", value === undefined ? "missing" : "invalid"));
  } else {
    addUnknownFields(settings, SETTINGS_FIELDS, "settings", diagnostics);
  }

  const rawFolder = settings.dailyNoteFolder;
  const normalizedFolder = typeof rawFolder === "string" ? normalizeFolder(rawFolder) : undefined;
  let dailyNoteFolder = DEFAULT_PLUGIN_SETTINGS.dailyNoteFolder;
  if (rawFolder === undefined) {
    diagnostics.push(diagnostic("field-repaired", "settings.dailyNoteFolder", "missing"));
  } else if (normalizedFolder === undefined) {
    diagnostics.push(diagnostic("field-repaired", "settings.dailyNoteFolder", "invalid"));
  } else {
    dailyNoteFolder = normalizedFolder;
    if (normalizedFolder !== rawFolder) {
      diagnostics.push(diagnostic("field-repaired", "settings.dailyNoteFolder", "normalized"));
    }
  }

  const rawUrgentTrigger = settings.urgentTrigger;
  let urgentTrigger = DEFAULT_PLUGIN_SETTINGS.urgentTrigger;
  if (rawUrgentTrigger === undefined) {
    diagnostics.push(diagnostic("field-repaired", "settings.urgentTrigger", "missing"));
  } else if (typeof rawUrgentTrigger !== "string") {
    diagnostics.push(diagnostic("field-repaired", "settings.urgentTrigger", "invalid"));
  } else {
    urgentTrigger = rawUrgentTrigger.replace(/\s/gu, "");
    if (urgentTrigger !== rawUrgentTrigger) {
      diagnostics.push(diagnostic("field-repaired", "settings.urgentTrigger", "normalized"));
    }
  }

  return Object.freeze({
    language: repaired(
      settings.language,
      DEFAULT_PLUGIN_SETTINGS.language,
      "settings.language",
      diagnostics,
      (candidate): candidate is PluginLanguage => candidate === "en" || candidate === "zh",
    ),
    chartStartHour: repaired(
      settings.chartStartHour,
      DEFAULT_PLUGIN_SETTINGS.chartStartHour,
      "settings.chartStartHour",
      diagnostics,
      (candidate): candidate is PluginSettings["chartStartHour"] => acceptedChoice(candidate, CHART_START_HOURS),
    ),
    chartEndHour: repaired(
      settings.chartEndHour,
      DEFAULT_PLUGIN_SETTINGS.chartEndHour,
      "settings.chartEndHour",
      diagnostics,
      (candidate): candidate is PluginSettings["chartEndHour"] => acceptedChoice(candidate, CHART_END_HOURS),
    ),
    componentPrefix: repaired(
      settings.componentPrefix,
      DEFAULT_PLUGIN_SETTINGS.componentPrefix,
      "settings.componentPrefix",
      diagnostics,
      (candidate): candidate is string => typeof candidate === "string",
    ),
    legendMaxLength: repaired(
      settings.legendMaxLength,
      DEFAULT_PLUGIN_SETTINGS.legendMaxLength,
      "settings.legendMaxLength",
      diagnostics,
      (candidate): candidate is PluginSettings["legendMaxLength"] => acceptedChoice(candidate, LEGEND_MAX_LENGTHS),
    ),
    defaultDurationMinutes: repaired(
      settings.defaultDurationMinutes,
      DEFAULT_PLUGIN_SETTINGS.defaultDurationMinutes,
      "settings.defaultDurationMinutes",
      diagnostics,
      (candidate): candidate is PluginSettings["defaultDurationMinutes"] => acceptedChoice(candidate, DEFAULT_DURATIONS),
    ),
    urgentTrigger,
    executionEnabled: repaired(
      settings.executionEnabled,
      DEFAULT_PLUGIN_SETTINGS.executionEnabled,
      "settings.executionEnabled",
      diagnostics,
      (candidate): candidate is boolean => typeof candidate === "boolean",
    ),
    keepTimingFirst: repaired(
      settings.keepTimingFirst,
      DEFAULT_PLUGIN_SETTINGS.keepTimingFirst,
      "settings.keepTimingFirst",
      diagnostics,
      (candidate): candidate is boolean => typeof candidate === "boolean",
    ),
    pomoThresholdMinutes: repaired(
      settings.pomoThresholdMinutes,
      DEFAULT_PLUGIN_SETTINGS.pomoThresholdMinutes,
      "settings.pomoThresholdMinutes",
      diagnostics,
      (candidate): candidate is PluginSettings["pomoThresholdMinutes"] => acceptedChoice(candidate, POMO_THRESHOLDS),
    ),
    recentRetentionMinutes: repaired(
      settings.recentRetentionMinutes,
      DEFAULT_PLUGIN_SETTINGS.recentRetentionMinutes,
      "settings.recentRetentionMinutes",
      diagnostics,
      (candidate): candidate is number => typeof candidate === "number"
        && Number.isSafeInteger(candidate)
        && candidate >= 0,
    ),
    forgottenWarningMinutes: repaired(
      settings.forgottenWarningMinutes,
      DEFAULT_PLUGIN_SETTINGS.forgottenWarningMinutes,
      "settings.forgottenWarningMinutes",
      diagnostics,
      (candidate): candidate is number => typeof candidate === "number"
        && Number.isSafeInteger(candidate)
        && candidate >= 0,
    ),
    dailyNoteFolder,
    dailyNoteFormat: repaired(
      settings.dailyNoteFormat,
      DEFAULT_PLUGIN_SETTINGS.dailyNoteFormat,
      "settings.dailyNoteFormat",
      diagnostics,
      (candidate): candidate is string => typeof candidate === "string" && validDailyNoteFormat(candidate),
    ),
  });
}

function validEpochMilliseconds(value: unknown): value is number | null {
  return value === null
    || (typeof value === "number"
      && Number.isSafeInteger(value)
      && value >= 0
      && value <= MAX_DATE_EPOCH_MS);
}

function freezeData(
  settings: PluginSettings,
  taskPomoStartEpochMs: number | null,
  standalonePomoStartEpochMs: number | null,
  v2?: V2Settings,
): PluginDataDocument {
  return Object.freeze({
    schemaVersion: PLUGIN_DATA_SCHEMA_VERSION,
    settings,
    taskPomoStartEpochMs,
    standalonePomoStartEpochMs,
    ...(v2 !== undefined ? { v2 } : {}),
  });
}

function freezeValidation(
  data: PluginDataDocument,
  diagnostics: PluginDataDiagnostic[],
): PluginDataValidation {
  return Object.freeze({ data, diagnostics: Object.freeze(diagnostics) });
}

function freshPluginData(options?: HostPluginSeed): PluginDataDocument {
  const language = options?.hostLanguage === undefined
    ? DEFAULT_PLUGIN_SETTINGS.language
    : pluginLanguageFromHost(options.hostLanguage);
  let dailyNoteFolder = DEFAULT_PLUGIN_SETTINGS.dailyNoteFolder;
  let dailyNoteFormat = DEFAULT_PLUGIN_SETTINGS.dailyNoteFormat;
  const hostDailyNote = options?.hostDailyNote;
  if (hostDailyNote) {
    if (typeof hostDailyNote.folder === "string") {
      const normalized = normalizeFolder(hostDailyNote.folder);
      if (normalized !== undefined) dailyNoteFolder = normalized;
    }
    if (typeof hostDailyNote.format === "string" && validDailyNoteFormat(hostDailyNote.format)) {
      dailyNoteFormat = hostDailyNote.format;
    }
  }
  if (
    language === DEFAULT_PLUGIN_SETTINGS.language
    && dailyNoteFolder === DEFAULT_PLUGIN_SETTINGS.dailyNoteFolder
    && dailyNoteFormat === DEFAULT_PLUGIN_SETTINGS.dailyNoteFormat
  ) {
    return DEFAULT_PLUGIN_DATA;
  }
  return freezeData({
    ...DEFAULT_PLUGIN_SETTINGS,
    language,
    dailyNoteFolder,
    dailyNoteFormat,
  }, null, null);
}

export function validatePluginData(
  value: unknown,
  options?: HostPluginSeed,
): PluginDataValidation {
  if (value === undefined || value === null) {
    return freezeValidation(freshPluginData(options), []);
  }
  if (!isRecord(value)) {
    return freezeValidation(
      DEFAULT_PLUGIN_DATA,
      [diagnostic("field-repaired", "$", "invalid")],
    );
  }

  const diagnostics: PluginDataDiagnostic[] = [];
  addUnknownFields(value, DATA_FIELDS, "", diagnostics);
  if (value.schemaVersion !== PLUGIN_DATA_SCHEMA_VERSION) {
    diagnostics.push(diagnostic(
      "field-repaired",
      "schemaVersion",
      value.schemaVersion === undefined ? "missing" : "unsupported-schema",
    ));
    return freezeValidation(DEFAULT_PLUGIN_DATA, diagnostics);
  }

  const settings = validateSettings(value.settings, diagnostics);
  const taskPomoStartEpochMs = repaired(
    value.taskPomoStartEpochMs,
    null,
    "taskPomoStartEpochMs",
    diagnostics,
    validEpochMilliseconds,
  );
  const standalonePomoStartEpochMs = repaired(
    value.standalonePomoStartEpochMs,
    null,
    "standalonePomoStartEpochMs",
    diagnostics,
    validEpochMilliseconds,
  );
  let v2: V2Settings | undefined;
  if (value.v2 !== undefined) {
    const validatedV2 = validateV2Settings(value.v2);
    v2 = validatedV2.settings;
    if (validatedV2.repaired) {
      diagnostics.push(diagnostic("field-repaired", "v2", "normalized"));
    }
  }
  return freezeValidation(
    freezeData(settings, taskPomoStartEpochMs, standalonePomoStartEpochMs, v2),
    diagnostics,
  );
}

function cloneData(data: PluginDataDocument): PluginDataDocument {
  return {
    schemaVersion: PLUGIN_DATA_SCHEMA_VERSION,
    settings: { ...data.settings },
    taskPomoStartEpochMs: data.taskPomoStartEpochMs,
    standalonePomoStartEpochMs: data.standalonePomoStartEpochMs,
    ...(data.v2 !== undefined ? { v2: structuredClone(data.v2) } : {}),
  };
}

function sameData(left: PluginDataDocument, right: PluginDataDocument): boolean {
  if (
    left.schemaVersion !== right.schemaVersion
    || left.taskPomoStartEpochMs !== right.taskPomoStartEpochMs
    || left.standalonePomoStartEpochMs !== right.standalonePomoStartEpochMs
  ) return false;
  for (const key of SETTINGS_FIELDS) {
    const setting = key as keyof PluginSettings;
    if (left.settings[setting] !== right.settings[setting]) return false;
  }
  if (left.v2 !== undefined || right.v2 !== undefined) {
    if (left.v2 === undefined || right.v2 === undefined) return false;
    if (JSON.stringify(left.v2) !== JSON.stringify(right.v2)) return false;
  }
  return true;
}

function snapshot(
  revision: number,
  validation: PluginDataValidation,
): PluginDataSnapshot {
  return Object.freeze({
    revision,
    data: validation.data,
    diagnostics: validation.diagnostics,
  });
}

export class PluginDataStoppedError extends Error {
  constructor() {
    super("Plugin data store is stopped");
    this.name = "PluginDataStoppedError";
  }
}

export class PluginDataReadbackError extends Error {
  constructor() {
    super("Saved plugin data could not be confirmed by read-back");
    this.name = "PluginDataReadbackError";
  }
}

export class PluginDataStore {
  readonly #port: PluginDataPort;
  readonly #hostSeed: HostPluginSeed | undefined;
  #snapshot = snapshot(0, freezeValidation(DEFAULT_PLUGIN_DATA, []));
  #confirmed: PluginDataDocument = DEFAULT_PLUGIN_DATA;
  #loaded = false;
  #seedUnpersisted = false;
  #loading: Promise<PluginDataSnapshot> | undefined;
  #tail: Promise<void> = Promise.resolve();
  #stopped = false;
  #stopPromise: Promise<void> | undefined;

  constructor(port: PluginDataPort, options?: HostPluginSeed) {
    this.#port = port;
    this.#hostSeed = options;
  }

  get snapshot(): PluginDataSnapshot {
    return this.#snapshot;
  }

  get data(): PluginDataDocument {
    return this.#snapshot.data;
  }

  get revision(): number {
    return this.#snapshot.revision;
  }

  load(): Promise<PluginDataSnapshot> {
    if (this.#stopped) return Promise.reject(new PluginDataStoppedError());
    if (this.#loaded) return Promise.resolve(this.#snapshot);
    if (this.#loading) return this.#loading;

    const operation = this.#tail.then(async () => {
      const stored = await this.#port.load();
      const validation = validatePluginData(stored, this.#hostSeed);
      if (isAbsentPluginData(stored)) this.#seedUnpersisted = true;
      if (this.#stopped) throw new PluginDataStoppedError();
      this.#confirmed = validation.data;
      this.#snapshot = snapshot(this.#snapshot.revision + 1, validation);
      this.#loaded = true;
      return this.#snapshot;
    });
    this.#loading = operation;
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    void operation.finally(() => {
      this.#loading = undefined;
    }).catch(() => undefined);
    return operation;
  }

  update(updater: PluginDataUpdater): Promise<PluginDataSnapshot> {
    if (this.#stopped) return Promise.reject(new PluginDataStoppedError());
    if (!this.#loaded) {
      return Promise.reject(new Error("Plugin data must be loaded before it is updated"));
    }

    const operation = this.#tail.then(async () => {
      const validation = validatePluginData(updater(this.#confirmed));
      await this.#writeConfirmed(validation);
      this.#confirmed = validation.data;
      this.#seedUnpersisted = false;
      if (this.#stopped) throw new PluginDataStoppedError();
      this.#snapshot = snapshot(this.#snapshot.revision + 1, validation);
      return this.#snapshot;
    });
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  saveV2Settings(v2: V2Settings): Promise<PluginDataSnapshot> {
    return this.update((current) => ({ ...current, v2 }));
  }

  persistSeededIfNeeded(): Promise<PluginDataSnapshot> {
    if (this.#stopped) return Promise.reject(new PluginDataStoppedError());
    if (!this.#loaded) {
      return Promise.reject(new Error("Plugin data must be loaded before it is updated"));
    }
    if (!this.#seedUnpersisted) return Promise.resolve(this.#snapshot);

    const operation = this.#tail.then(async () => {
      if (!this.#seedUnpersisted) return this.#snapshot;
      const validation = Object.freeze({
        data: this.#confirmed,
        diagnostics: this.#snapshot.diagnostics,
      });
      await this.#writeConfirmed(validation);
      this.#seedUnpersisted = false;
      if (this.#stopped) throw new PluginDataStoppedError();
      this.#snapshot = snapshot(this.#snapshot.revision + 1, validation);
      return this.#snapshot;
    });
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async #writeConfirmed(validation: PluginDataValidation): Promise<void> {
    await this.#port.save(validation.data);
    const stored = await this.#port.load();
    const confirmed = validatePluginData(stored);
    if (
      isAbsentPluginData(stored)
      || !sameData(validation.data, confirmed.data)
      || confirmed.diagnostics.length > 0
    ) {
      throw new PluginDataReadbackError();
    }
  }

  stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    this.#stopped = true;
    this.#stopPromise = this.#tail;
    return this.#stopPromise;
  }
}

export class InMemoryPluginDataPort implements PluginDataPort {
  #data: unknown;
  #saveCount = 0;

  constructor(initialData?: unknown) {
    this.#data = initialData === undefined ? undefined : structuredClone(initialData);
  }

  get saveCount(): number {
    return this.#saveCount;
  }

  async load(): Promise<unknown> {
    return this.#data === undefined ? undefined : structuredClone(this.#data);
  }

  async save(data: PluginDataDocument): Promise<void> {
    this.#data = cloneData(data);
    this.#saveCount += 1;
  }
}
