import { mergeTimeIntervals, sumUnionMinutes, type TimeRangeInterval } from "../../../core/metrics";
import { redactText } from "../../../core/redactor";
import type {
  AgentProviderId,
  SessionProgressSnapshot,
  SessionStatus,
  TokenUsage,
} from "../../../core/v2-types";
import type { HostFileStat, LocalHostPort } from "../../host/host-port";
import type {
  AgentCollector,
  CollectedRound,
  CollectedSession,
  CollectedToolCall,
  CollectorScanOptions,
  CollectorScanResult,
  ProviderCatalogEntry,
} from "../collector-types";
import {
  IncrementalJsonlCursorStore,
  scanJsonlIncremental,
} from "../jsonl-cursor";
import { readSqliteRowsSafe, type SqliteCandidateQuery } from "../sqlite-reader";

const MAX_TOOL_SUMMARY_CHARS = 240;
const MAX_TOOL_REDACT_INPUT_CHARS = 1_024;
const MAX_RETAINED_PROMPT_CHARS = 512;
const MAX_RETAINED_REPLY_CHARS = 2_048;
const MAX_RETAINED_REPLIES_PER_SESSION = 12;
const MAX_CURRENT_ACTION_CHARS = 96;

/**
 * Detects provider rate-limit / quota exhaustion messages (`429`, `rate_limit_error`,
 * `usage limit`, `quota exceeded`, `too many requests`, `hit limit`, `限额`).
 */
export function isRateLimitErrorText(raw: string | undefined): boolean {
  if (!raw) return false;
  return /\b429\b|rate[\s_-]?limit|usage[\s_-]?limit|quota[\s_-]?(?:exceeded|exhausted|limit)|too many requests|hit[\s_-]+(?:the[\s_-]+)?limit|limit[\s_-]+(?:reached|exceeded)|overloaded_error|限额|额度[^\n]{0,6}(?:用完|耗尽|超限|不足)/i.test(
    raw,
  );
}

const APPROVAL_REQUEST_RE =
  /(?:^|[./_-])(?:permission[/_]request|approval[/_]request(?:ed)?|exec[/_]approval[/_]request|apply[/_]patch[/_]approval[/_]request|tool[/_]approval[/_]request|request[/_](?:permission|approval)|needs[/_]approval)(?:$|[./_-])/i;
const PENDING_APPROVAL_STATUS_RE =
  /(?:^|[._-])(?:pending|waiting|needs|requested)[._-]?(?:approval|permission|input)(?:$|[._-])/i;
const TOOL_RESULT_TYPE_RE =
  /(?:^|[./_-])(?:tool_result|toolresult|function_call_output|function_result|exec_command_output|tool\/result)(?:$|[./_-])/i;
const ERROR_RECORD_TYPE_RE = /(?:^|[./_-])(?:error|turn_error|session_error|turn\/error|error\/message)(?:$|[./_-])/i;
const COMPLETED_STEP_STATUS_RE = /^(?:completed?|done|finished|resolved)$/i;
const ACTIVE_STEP_STATUS_RE = /^(?:in[_-]?progress|active|running|doing|started)$/i;

function parseToolInputRecord(raw: unknown): Readonly<Record<string, unknown>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      return asRecord(JSON.parse(trimmed) as unknown);
    } catch {
      return undefined;
    }
  }
  return asRecord(raw);
}

function formatCurrentAction(toolName: string, summary?: string): string {
  const combined = summary ? `${toolName} ${summary}` : toolName;
  const oneLine = combined.replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_CURRENT_ACTION_CHARS
    ? `${oneLine.slice(0, MAX_CURRENT_ACTION_CHARS - 1)}…`
    : oneLine;
}

function planStepLabel(step: Readonly<Record<string, unknown>>): string | undefined {
  return asString(step.activeForm) ?? asString(step.active_form) ?? asString(step.step) ?? asString(step.content) ?? asString(step.title) ?? asString(step.text);
}

function applyTodoSnapshot(
  acc: TranscriptSessionAccumulator,
  steps: readonly unknown[],
): void {
  let completed = 0;
  let activeLabel: string | undefined;
  let fallbackLabel: string | undefined;
  for (const rawStep of steps) {
    const step = asRecord(rawStep);
    if (!step) continue;
    const status = asString(step.status) ?? "";
    if (COMPLETED_STEP_STATUS_RE.test(status)) completed += 1;
    if (ACTIVE_STEP_STATUS_RE.test(status)) activeLabel = activeLabel ?? planStepLabel(step);
    fallbackLabel = planStepLabel(step) ?? fallbackLabel;
  }
  acc.totalSteps = steps.length;
  acc.completedSteps = Math.min(completed, steps.length);
  const actionLabel = activeLabel ?? fallbackLabel;
  if (actionLabel) acc.currentAction = formatCurrentAction("", actionLabel).trim();
}

function recomputeTaskToolProgress(acc: TranscriptSessionAccumulator): void {
  if (acc.taskStatusById.size === 0) return;
  let completed = 0;
  for (const done of acc.taskStatusById.values()) {
    if (done) completed += 1;
  }
  acc.totalSteps = acc.taskStatusById.size;
  acc.completedSteps = Math.min(completed, acc.taskStatusById.size);
}

/**
 * Folds TodoWrite / update_plan / TaskCreate / TaskUpdate tool usage into live step progress.
 */
function applyToolProgress(
  acc: TranscriptSessionAccumulator,
  toolName: string,
  rawInput: unknown,
): void {
  const normalizedName = toolName.toLowerCase().replace(/[\s_-]+/g, "");
  const input = parseToolInputRecord(rawInput);

  if (normalizedName === "todowrite" || normalizedName === "updatetodos" || normalizedName === "writetodos") {
    const steps = Array.isArray(input?.todos)
      ? input.todos
      : Array.isArray(input?.items)
        ? input.items
        : Array.isArray(input?.steps)
          ? input.steps
          : undefined;
    if (steps) applyTodoSnapshot(acc, steps);
    return;
  }

  if (normalizedName === "updateplan") {
    const steps = Array.isArray(input?.plan)
      ? input.plan
      : Array.isArray(input?.steps)
        ? input.steps
        : Array.isArray(input?.todos)
          ? input.todos
          : undefined;
    if (steps) applyTodoSnapshot(acc, steps);
    return;
  }

  if (normalizedName === "taskcreate") {
    const taskId =
      asString(input?.taskId)
      ?? asString(input?.task_id)
      ?? asString(input?.id)
      ?? `task-${acc.taskSequence++}`;
    const status = asString(input?.status) ?? "pending";
    acc.taskStatusById.set(taskId, COMPLETED_STEP_STATUS_RE.test(status));
    recomputeTaskToolProgress(acc);
    return;
  }

  if (normalizedName === "taskupdate") {
    const taskId = asString(input?.taskId) ?? asString(input?.task_id) ?? asString(input?.id);
    if (!taskId) return;
    const status = asString(input?.status) ?? "";
    acc.taskStatusById.set(taskId, COMPLETED_STEP_STATUS_RE.test(status));
    recomputeTaskToolProgress(acc);
  }
}

/**
 * Copies a bounded substring into an independent flat JS string so V8 `SlicedString`
 * descriptors cannot pin multi-megabyte JSONL transcript chunks or tool outputs in heap.
 */
function detachSlicedString(str: string): string {
  const len = str.length;
  if (len === 0) return "";
  if (len <= 4_096) {
    const codes = new Array<number>(len);
    for (let i = 0; i < len; i += 1) codes[i] = str.charCodeAt(i);
    return String.fromCharCode(...codes);
  }
  let out = "";
  const chunk = new Array<number>(4_096);
  for (let offset = 0; offset < len; offset += 4_096) {
    const end = Math.min(len, offset + 4_096);
    const size = end - offset;
    chunk.length = size;
    for (let i = 0; i < size; i += 1) chunk[i] = str.charCodeAt(offset + i);
    out += String.fromCharCode(...chunk);
  }
  return out;
}

function redactAndBoundSummary(raw: string): string {
  // Slice multi-MB payloads before running 14 redaction regexes, keeping a generous window
  // so secrets overlapping the 240-char boundary (JWTs, PEM headers, Bearer tokens) are always redacted.
  const limit = raw.includes("BEGIN") ? 2_048 : MAX_TOOL_REDACT_INPUT_CHARS;
  const candidate = raw.length > limit ? raw.slice(0, limit) : raw;
  const bounded = redactText(candidate).replace(/\s+/g, " ").trim().slice(0, MAX_TOOL_SUMMARY_CHARS);
  return raw.length >= 1_024 ? detachSlicedString(bounded) : bounded;
}

function stringifyBoundedObjectPreview(rec: Readonly<Record<string, unknown>>): string | undefined {
  const keys = Object.keys(rec);
  if (keys.length === 0) return undefined;
  const preview: Record<string, unknown> = {};
  const maxKeys = Math.min(keys.length, 8);
  for (let i = 0; i < maxKeys; i += 1) {
    const key = keys[i]!;
    const val = rec[key];
    if (typeof val === "string" && val.length > 320) {
      preview[key] = val.slice(0, 320);
    } else if (val && typeof val === "object") {
      preview[key] = Array.isArray(val) ? `[Array(${val.length})]` : "{...}";
    } else {
      preview[key] = val;
    }
  }
  return JSON.stringify(preview);
}

/**
 * Extracts a bounded, secret-redacted command/path summary from a tool call's
 * structured `input` object or JSON-encoded `arguments` string (`P1-1`).
 */
export function summarizeToolInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;

  let normalized: unknown = input;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        normalized = JSON.parse(trimmed) as unknown;
      } catch {
        return redactAndBoundSummary(trimmed);
      }
    } else {
      return redactAndBoundSummary(trimmed);
    }
  }

  const rec = asRecord(normalized);
  if (!rec) {
    const fallback = typeof normalized === "string" ? normalized : JSON.stringify(normalized);
    if (!fallback) return undefined;
    return redactAndBoundSummary(fallback);
  }

  const commandField =
    asString(rec.command)
    ?? asString(rec.cmd)
    ?? asString(rec.script)
    ?? asString(rec.code);
  if (commandField) {
    return redactAndBoundSummary(commandField);
  }

  const pathKeys = [
    "file_path",
    "filePath",
    "target_file",
    "targetFile",
    "path",
    "TargetFile",
    "AbsolutePath",
    "source",
    "src",
    "destination",
    "dest",
    "url",
    "uri",
    "pattern",
    "query",
  ] as const;
  const parts: string[] = [];
  for (const key of pathKeys) {
    const val = asString(rec[key]);
    if (val && !parts.includes(val)) parts.push(val);
  }
  const raw = parts.length > 0 ? parts.join(" ") : stringifyBoundedObjectPreview(rec);
  if (!raw || raw === "{}") return undefined;
  return redactAndBoundSummary(raw);
}

/**
 * Bounded concurrent async map preserving input order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export interface SqliteFileStamp {
  readonly stat: HostFileStat;
  readonly stamp: string;
  readonly effectiveMtimeMs: number;
}

/**
 * Computes a combined change stamp for a SQLite DB + its optional `-wal` sidecar
 * so cached SQLite query results invalidate immediately on WAL writes.
 */
export async function statSqliteFileStamp(
  host: LocalHostPort,
  dbPath: string,
): Promise<SqliteFileStamp | undefined> {
  const [mainStat, walStat] = await Promise.all([
    host.stat(dbPath),
    host.stat(`${dbPath}-wal`),
  ]);
  if (!mainStat?.isFile) return undefined;
  const effectiveMtimeMs = Math.max(mainStat.mtimeMs, walStat?.mtimeMs ?? 0);
  const stamp = `${mainStat.mtimeMs}:${mainStat.sizeBytes}:${walStat?.mtimeMs ?? 0}:${walStat?.sizeBytes ?? 0}`;
  return { stat: mainStat, stamp, effectiveMtimeMs };
}

const RUNNING_THRESHOLD_MS = 3 * 60_000;
const MAX_ACTIVE_IDLE_GAP_MS = 60 * 60_000;
const MIN_BURST_MS = 60_000;

/**
 * Clusters chronologically ordered event timestamps into bounded active work intervals,
 * preventing multi-hour/multi-day idle gaps from inflating active duration or painting
 * solid 24-hour blocks on the Spiral and Dashboard.
 */
export function clusterActiveIntervals(
  timestamps: readonly number[],
  maxIdleGapMs = MAX_ACTIVE_IDLE_GAP_MS,
): readonly TimeRangeInterval[] {
  const sorted = timestamps
    .filter((ts) => Number.isFinite(ts) && ts > 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return Object.freeze([]);

  const intervals: TimeRangeInterval[] = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;

  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur - prev <= maxIdleGapMs) {
      prev = cur;
    } else {
      intervals.push(Object.freeze({ startMs: start, endMs: Math.max(start + MIN_BURST_MS, prev) }));
      start = cur;
      prev = cur;
    }
  }
  intervals.push(Object.freeze({ startMs: start, endMs: Math.max(start + MIN_BURST_MS, prev) }));
  return mergeTimeIntervals(intervals);
}

const NON_WORKSPACE_FILE_EXT_RE =
  /\.(?:db|sqlite|sqlite3|vscdb|jsonl|json|log|zstd|md|txt|lock|wal|shm|blob|tmp|bak|plist)$/i;

/**
 * Returns `true` when `rawPath` looks like a local workspace/project directory path
 * rather than a database, transcript, or artifact file (e.g. `store.db`, `state.vscdb`).
 */
export function isPlausibleWorkspaceDirPath(rawPath: string | undefined): rawPath is string {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized) return false;
  const base = normalized.split("/").pop() ?? "";
  if (!base) return false;
  return !NON_WORKSPACE_FILE_EXT_RE.test(base);
}

/**
 * Decodes `file://` workspace URIs (e.g. from Antigravity CLI `conversation_summaries.db`)
 * into clean local filesystem paths without throwing on malformed percent encodings,
 * and rejects obvious non-directory database/log files such as `store.db`.
 */
export function normalizeLocalWorkspacePath(raw?: string): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  if (cleaned.startsWith("file://")) {
    cleaned = cleaned.replace(/^file:\/\//i, "");
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw path if percent-encoding is malformed
    }
    if (/^\/[A-Za-z]:\//.test(cleaned)) cleaned = cleaned.slice(1);
  }
  return isPlausibleWorkspaceDirPath(cleaned) ? cleaned : undefined;
}

export function parseJsonlText(text: string): readonly Readonly<Record<string, unknown>>[] {
  const records: Readonly<Record<string, unknown>>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(Object.freeze(parsed as Record<string, unknown>));
      }
    } catch {
      // Skip malformed line
    }
  }
  return Object.freeze(records);
}

export async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

const MIN_VALID_EPOCH_MS = 946_684_800_000; // 2000-01-01T00:00:00Z
const MAX_VALID_EPOCH_MS = 4_102_444_800_000; // 2100-01-01T00:00:00Z
const MAX_FUTURE_STATUS_SKEW_MS = 60_000;

export function asEpochMs(value: unknown): number | undefined {
  const num = asNumber(value);
  if (num !== undefined) {
    if (num <= 0) return undefined;
    let ms: number;
    if (num >= 1e17) {
      // Epoch nanoseconds -> milliseconds
      ms = Math.round(num / 1_000_000);
    } else if (num >= 1e14) {
      // Epoch microseconds -> milliseconds
      ms = Math.round(num / 1_000);
    } else if (num >= 1e11) {
      // Epoch milliseconds
      ms = Math.round(num);
    } else {
      // Epoch seconds -> milliseconds
      ms = Math.round(num * 1_000);
    }
    return Number.isFinite(ms) && ms >= MIN_VALID_EPOCH_MS && ms <= MAX_VALID_EPOCH_MS
      ? ms
      : undefined;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= MIN_VALID_EPOCH_MS && parsed <= MAX_VALID_EPOCH_MS) {
      return parsed;
    }
  }
  return undefined;
}

export function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

export function sanitizeSessionTitle(raw: string): string {
  let cleaned = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/<SYSTEM_INSTRUCTION>[\s\S]*?<\/SYSTEM_INSTRUCTION>/gi, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .trim();

  // If the text starts with an Orca worker dispatch preamble, extract the actual task body after === TASK ===
  const taskMarker = /===\s*TASK\s*===/i.exec(cleaned);
  if (taskMarker && /You are working inside Orca|orca orchestration/i.test(cleaned.slice(0, taskMarker.index))) {
    cleaned = cleaned.slice(taskMarker.index + taskMarker[0].length).trim();
  }

  // Strip leading `[Orca: ...]` context tags (possibly repeated)
  cleaned = cleaned.replace(/^(?:\[Orca:[^\]]*\]\s*)+/i, "").trim();

  return cleaned.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function summarizeText(raw: string, maxChars = 72): string {
  const maxPrefix = Math.max(maxChars * 8, 512);
  const candidate = raw.length > maxPrefix ? raw.slice(0, maxPrefix) : raw;
  const oneLine = candidate.replace(/\s+/g, " ").trim();
  let result: string;
  if (oneLine.length <= maxChars) {
    if (raw.length <= maxPrefix) {
      result = oneLine;
    } else {
      const fullOneLine = raw.replace(/\s+/g, " ").trim();
      result =
        fullOneLine.length <= maxChars
          ? fullOneLine
          : `${fullOneLine.slice(0, Math.max(1, maxChars - 1))}…`;
    }
  } else {
    result = `${oneLine.slice(0, Math.max(1, maxChars - 1))}…`;
  }
  return raw.length >= 512 ? detachSlicedString(result) : result;
}

export function projectNameFromPath(workspacePath?: string): string | undefined {
  if (!workspacePath) return undefined;
  const cleaned = workspacePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const segments = cleaned.split("/").filter(Boolean);
  return segments[segments.length - 1];
}

export function normalizeSessionStatus(
  rawStatus: unknown,
  lastActiveAtEpochMs: number,
  nowEpochMs: number,
  hasPendingQuestion = false,
): SessionStatus {
  const lower = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  if (lower === "error" || lower === "failed") return "error";
  if (
    hasPendingQuestion
    || lower === "waiting"
    || lower === "waiting-reply"
    || lower === "waiting_reply"
    || lower === "needs_approval"
    || lower === "needok"
    || lower === "pending_input"
  ) {
    return "waiting-reply";
  }
  if (lower === "unclaimed") return "unclaimed";
  if (
    lower === "rate-limited"
    || lower === "rate_limited"
    || lower === "ratelimited"
    || lower === "rate_limit"
    || lower === "hitlimit"
    || lower === "hit-limit"
  ) {
    return "rate-limited";
  }
  if (lower === "completed" || lower === "done" || lower === "idle" || lower === "finished") {
    return "completed";
  }
  const deltaMs = nowEpochMs - lastActiveAtEpochMs;
  if (lower === "running" || lower === "active" || lower === "in_progress") {
    return deltaMs >= -MAX_FUTURE_STATUS_SKEW_MS && deltaMs <= RUNNING_THRESHOLD_MS * 2
      ? "running"
      : "completed";
  }
  return deltaMs >= -MAX_FUTURE_STATUS_SKEW_MS && deltaMs <= RUNNING_THRESHOLD_MS
    ? "running"
    : "completed";
}

const HIDDEN_THOUGHT_BLOCK_TYPES = new Set([
  "thinking",
  "reasoning",
  "thought",
  "redacted_thinking",
]);

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else {
        const rec = asRecord(item);
        const blockType = asString(rec?.type)?.toLowerCase();
        if (blockType && HIDDEN_THOUGHT_BLOCK_TYPES.has(blockType)) continue;
        const txt = asString(rec?.text) ?? asString(rec?.content) ?? asString(rec?.value);
        if (txt) parts.push(txt);
      }
    }
    return parts.join("\n").trim();
  }
  const rec = asRecord(content);
  const blockType = asString(rec?.type)?.toLowerCase();
  if (blockType && HIDDEN_THOUGHT_BLOCK_TYPES.has(blockType)) return "";
  return asString(rec?.text) ?? asString(rec?.content) ?? "";
}

function asNonNegativeNumber(value: unknown): number | undefined {
  const num = asNumber(value);
  return num !== undefined && num >= 0 ? num : undefined;
}

export function extractTokenUsageFromRecord(record: Readonly<Record<string, unknown>>): TokenUsage {
  const usageObj = asRecord(record.usage) ?? asRecord(asRecord(record.message)?.usage) ?? record;
  const inputTokens =
    asNonNegativeNumber(usageObj.input_tokens)
    ?? asNonNegativeNumber(usageObj.inputTokens)
    ?? asNonNegativeNumber(usageObj.tokens_input)
    ?? asNonNegativeNumber(usageObj.prompt_tokens)
    ?? asNonNegativeNumber(usageObj.promptTokens);
  const outputTokens =
    asNonNegativeNumber(usageObj.output_tokens)
    ?? asNonNegativeNumber(usageObj.outputTokens)
    ?? asNonNegativeNumber(usageObj.tokens_output)
    ?? asNonNegativeNumber(usageObj.completion_tokens)
    ?? asNonNegativeNumber(usageObj.completionTokens);
  const cacheReadTokens =
    asNonNegativeNumber(usageObj.cache_read_input_tokens)
    ?? asNonNegativeNumber(usageObj.cache_read_tokens)
    ?? asNonNegativeNumber(usageObj.cached_input_tokens)
    ?? asNonNegativeNumber(usageObj.tokens_cache_read)
    ?? asNonNegativeNumber(usageObj.cacheReadTokens)
    ?? asNonNegativeNumber(usageObj.cached_tokens);
  const cacheWriteTokens =
    asNonNegativeNumber(usageObj.cache_creation_input_tokens)
    ?? asNonNegativeNumber(usageObj.cache_write_input_tokens)
    ?? asNonNegativeNumber(usageObj.cache_write_tokens)
    ?? asNonNegativeNumber(usageObj.tokens_cache_write)
    ?? asNonNegativeNumber(usageObj.cacheWriteTokens);
  const explicitTotal = asNonNegativeNumber(usageObj.total_tokens) ?? asNonNegativeNumber(usageObj.totalTokens);
  const summedParts = [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].filter(
    (v): v is number => v !== undefined,
  );
  const totalTokens =
    explicitTotal ?? (summedParts.length > 0 ? summedParts.reduce((a, b) => a + b, 0) : undefined);

  return Object.freeze({
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  });
}

export function maxTokenUsages(usages: readonly TokenUsage[]): TokenUsage {
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let totalTokens: number | undefined;

  for (const u of usages) {
    if (u.inputTokens !== undefined) {
      inputTokens = inputTokens === undefined ? u.inputTokens : Math.max(inputTokens, u.inputTokens);
    }
    if (u.outputTokens !== undefined) {
      outputTokens = outputTokens === undefined ? u.outputTokens : Math.max(outputTokens, u.outputTokens);
    }
    if (u.cacheReadTokens !== undefined) {
      cacheReadTokens =
        cacheReadTokens === undefined ? u.cacheReadTokens : Math.max(cacheReadTokens, u.cacheReadTokens);
    }
    if (u.cacheWriteTokens !== undefined) {
      cacheWriteTokens =
        cacheWriteTokens === undefined ? u.cacheWriteTokens : Math.max(cacheWriteTokens, u.cacheWriteTokens);
    }
    if (u.totalTokens !== undefined) {
      totalTokens = totalTokens === undefined ? u.totalTokens : Math.max(totalTokens, u.totalTokens);
    }
  }

  return Object.freeze({
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  });
}

export function sumTokenUsages(usages: readonly TokenUsage[]): TokenUsage {
  let hasIn = false;
  let hasOut = false;
  let hasCacheRead = false;
  let hasCacheWrite = false;
  let hasTotal = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;

  for (const u of usages) {
    if (u.inputTokens !== undefined) {
      hasIn = true;
      inputTokens += u.inputTokens;
    }
    if (u.outputTokens !== undefined) {
      hasOut = true;
      outputTokens += u.outputTokens;
    }
    if (u.cacheReadTokens !== undefined) {
      hasCacheRead = true;
      cacheReadTokens += u.cacheReadTokens;
    }
    if (u.cacheWriteTokens !== undefined) {
      hasCacheWrite = true;
      cacheWriteTokens += u.cacheWriteTokens;
    }
    if (u.totalTokens !== undefined) {
      hasTotal = true;
      totalTokens += u.totalTokens;
    }
  }
  if (!hasTotal && (hasIn || hasOut || hasCacheRead || hasCacheWrite)) {
    hasTotal = true;
    totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  }

  return Object.freeze({
    ...(hasIn ? { inputTokens } : {}),
    ...(hasOut ? { outputTokens } : {}),
    ...(hasCacheRead ? { cacheReadTokens } : {}),
    ...(hasCacheWrite ? { cacheWriteTokens } : {}),
    ...(hasTotal ? { totalTokens } : {}),
  });
}

interface MutableRawInterval {
  startMs: number;
  endMs: number;
}

function addEventTimestamp(
  intervals: MutableRawInterval[],
  ts: number,
  maxIdleGapMs = MAX_ACTIVE_IDLE_GAP_MS,
): void {
  if (!Number.isFinite(ts) || ts <= 0) return;
  const len = intervals.length;
  if (len === 0) {
    intervals.push({ startMs: ts, endMs: ts });
    return;
  }
  const last = intervals[len - 1]!;
  if (ts >= last.endMs) {
    if (ts - last.endMs <= maxIdleGapMs) {
      last.endMs = ts;
    } else {
      intervals.push({ startMs: ts, endMs: ts });
    }
    return;
  }
  let idx = len - 1;
  while (idx > 0 && intervals[idx - 1]!.startMs > ts) {
    idx -= 1;
  }
  if (intervals[idx]!.startMs <= ts && ts <= intervals[idx]!.endMs) {
    return;
  }
  intervals.splice(idx, 0, { startMs: ts, endMs: ts });
  let cur = Math.max(0, idx - 1);
  while (cur + 1 < intervals.length) {
    const a = intervals[cur]!;
    const b = intervals[cur + 1]!;
    if (b.startMs - a.endMs <= maxIdleGapMs) {
      if (b.endMs > a.endMs) a.endMs = b.endMs;
      intervals.splice(cur + 1, 1);
    } else {
      cur += 1;
    }
  }
}

export interface TranscriptMetadataOverrides {
  readonly title?: string;
  readonly workspacePath?: string;
  readonly parentSessionId?: string;
  readonly defaultRawStatus?: unknown;
}

/**
 * Compact incremental folding state for JSONL transcripts.
 * Keeps O(rounds + toolCalls + bursts) memory instead of retaining raw multi-MB JSONL records.
 */
export interface TranscriptSessionAccumulator {
  readonly provider: AgentProviderId;
  readonly filePath: string;
  readonly fallbackSessionId: string;
  readonly isContainerAggregator: boolean;
  recordCount: number;
  sessionId: string;
  nativeSessionId?: string;
  sessionUuid?: string;
  parentSessionId?: string;
  title?: string;
  firstPrompt?: string;
  workspacePath?: string;
  model?: string;
  rawStatus: unknown;
  hasPendingQuestion: boolean;
  toolCallCount: number;
  userPromptCount: number;
  currentAction: string | undefined;
  pendingApprovalTool: string | undefined;
  pendingApprovalTarget: string | undefined;
  rateLimited: boolean;
  completedSteps: number | undefined;
  totalSteps: number | undefined;
  readonly taskStatusById: Map<string, boolean>;
  taskSequence: number;
  startedAtEpochMs: number;
  lastActiveAtEpochMs: number;
  // Running sums for per-turn token usages
  usageCount: number;
  hasIn: boolean;
  sumIn: number;
  hasOut: boolean;
  sumOut: number;
  hasCacheRead: boolean;
  sumCacheRead: number;
  hasCacheWrite: boolean;
  sumCacheWrite: number;
  sumTotal: number;
  // Running maxes for cumulative token usages
  cumCount: number;
  maxIn?: number;
  maxOut?: number;
  maxCacheRead?: number;
  maxCacheWrite?: number;
  maxTotal?: number;
  readonly rawIntervals: MutableRawInterval[];
  readonly allToolCalls: CollectedToolCall[];
  readonly rounds: CollectedRound[];
  currentPrompt: string | undefined;
  currentRoundStart: number | undefined;
  currentRoundTools: CollectedToolCall[];
}

export function createTranscriptAccumulator(
  provider: AgentProviderId,
  filePath: string,
  fallbackSessionId: string,
  isContainerAggregator = false,
): TranscriptSessionAccumulator {
  return {
    provider,
    filePath,
    fallbackSessionId,
    isContainerAggregator,
    recordCount: 0,
    sessionId: fallbackSessionId,
    rawStatus: undefined,
    hasPendingQuestion: false,
    toolCallCount: 0,
    userPromptCount: 0,
    currentAction: undefined,
    pendingApprovalTool: undefined,
    pendingApprovalTarget: undefined,
    rateLimited: false,
    completedSteps: undefined,
    totalSteps: undefined,
    taskStatusById: new Map<string, boolean>(),
    taskSequence: 0,
    startedAtEpochMs: Number.POSITIVE_INFINITY,
    lastActiveAtEpochMs: 0,
    usageCount: 0,
    hasIn: false,
    sumIn: 0,
    hasOut: false,
    sumOut: 0,
    hasCacheRead: false,
    sumCacheRead: 0,
    hasCacheWrite: false,
    sumCacheWrite: 0,
    sumTotal: 0,
    cumCount: 0,
    rawIntervals: [],
    allToolCalls: [],
    rounds: [],
    currentPrompt: undefined,
    currentRoundStart: undefined,
    currentRoundTools: [],
  };
}

const GENERIC_ENVELOPE_TYPES = new Set(["event", "event_msg", "response_item", "message", "record"]);

function recordTypeCandidates(record: Readonly<Record<string, unknown>>): readonly string[] {
  const payload = asRecord(record.payload);
  const data = asRecord(record.data);
  const candidates: string[] = [];
  for (const raw of [record.type, payload?.type, data?.type]) {
    const type = asString(raw)?.toLowerCase();
    if (type && !candidates.includes(type)) candidates.push(type);
  }
  return candidates;
}

function recordTypeOf(record: Readonly<Record<string, unknown>>): string {
  const candidates = recordTypeCandidates(record);
  return candidates.find((type) => !GENERIC_ENVELOPE_TYPES.has(type)) ?? candidates[0] ?? "";
}

function isApprovalRequestRecord(record: Readonly<Record<string, unknown>>): boolean {
  if (recordTypeCandidates(record).some((type) => APPROVAL_REQUEST_RE.test(type))) return true;
  if (record.needsApproval === true || record.waitingForUser === true) return true;
  const status = asString(record.status);
  return status !== undefined && PENDING_APPROVAL_STATUS_RE.test(status);
}

function defaultApprovalToolForType(type: string): string {
  if (/exec_approval/i.test(type)) return "exec_command";
  if (/apply_patch/i.test(type)) return "apply_patch";
  if (/permission/i.test(type)) return "permission";
  if (/question|input_request|ask_user/i.test(type)) return "question";
  return "Approval";
}

function extractPendingApproval(
  record: Readonly<Record<string, unknown>>,
): Readonly<{ toolName: string; target?: string }> | undefined {
  if (!isApprovalRequestRecord(record)) return undefined;
  const payload = asRecord(record.payload);
  const data = asRecord(record.data);
  const permission = asRecord(record.permission);
  const type = recordTypeOf(record);
  const toolName =
    asString(record.toolName)
    ?? asString(record.tool)
    ?? asString(record.tool_name)
    ?? asString(payload?.toolName)
    ?? asString(payload?.tool_name)
    ?? asString(payload?.name)
    ?? asString(data?.toolName)
    ?? asString(data?.tool_name)
    ?? asString(data?.name)
    ?? asString(permission?.tool)
    ?? defaultApprovalToolForType(type);
  const targetCandidate =
    record.toolInput
    ?? record.tool_input
    ?? record.arguments
    ?? record.input
    ?? record.target
    ?? payload?.toolInput
    ?? payload?.arguments
    ?? payload?.input
    ?? payload?.command
    ?? payload?.cmd
    ?? payload?.reason
    ?? payload?.target
    ?? payload?.path
    ?? data?.toolInput
    ?? data?.arguments
    ?? data?.input
    ?? data?.command
    ?? data?.reason
    ?? data?.target
    ?? data?.path
    ?? record.path
    ?? permission?.target;
  const target = summarizeToolInput(targetCandidate);
  return Object.freeze({
    toolName,
    ...(target ? { target } : {}),
  });
}

function recordClearsPendingApproval(
  record: Readonly<Record<string, unknown>>,
  role: string,
  hasText: boolean,
): boolean {
  if (role === "user" || role === "human" || role === "prompt") return true;
  if (role === "assistant" || role === "model" || role === "response") return hasText;
  return recordTypeCandidates(record).some(
    (type) => TOOL_RESULT_TYPE_RE.test(type) || ERROR_RECORD_TYPE_RE.test(type),
  );
}

function collectRateLimitHaystack(
  record: Readonly<Record<string, unknown>>,
  role: string,
  text: string,
): string {
  const parts: string[] = [];
  const pushString = (value: unknown): void => {
    if (typeof value === "string" && value.trim().length > 0) parts.push(value);
    const num = asNumber(value);
    if (num === 429) parts.push("429");
  };
  const pushNestedError = (value: unknown): void => {
    const errorObj = asRecord(value);
    if (!errorObj) return;
    for (const key of ["message", "type", "code", "detail", "reason", "error"]) {
      pushString(errorObj[key]);
    }
  };
  for (const key of ["error", "errorMessage", "error_message", "errorCode", "error_code", "status", "message", "detail", "reason"]) {
    pushString(record[key]);
  }
  pushNestedError(record.error);
  for (const nested of [asRecord(record.payload), asRecord(record.data)]) {
    if (!nested) continue;
    for (const key of ["error", "errorMessage", "error_message", "errorCode", "error_code", "status", "message", "detail", "reason"]) {
      pushString(nested[key]);
    }
    pushNestedError(nested.error);
  }
  const types = recordTypeCandidates(record);
  if (types.some((type) => /error|rate.?limit|ratelimit/i.test(type))) {
    parts.push(...types);
    if (text) parts.push(text);
  } else if (role === "assistant" && text) {
    parts.push(text);
  }
  return parts.join("\n");
}

function applyRateLimitSignal(
  acc: TranscriptSessionAccumulator,
  record: Readonly<Record<string, unknown>>,
  role: string,
  text: string,
  hasAssistantActivity: boolean,
): void {
  const haystack = collectRateLimitHaystack(record, role, text);
  if (haystack && isRateLimitErrorText(haystack)) {
    acc.rateLimited = true;
    acc.hasPendingQuestion = false;
    acc.pendingApprovalTool = undefined;
    acc.pendingApprovalTarget = undefined;
    return;
  }
  if (role === "user" || role === "assistant" || (hasAssistantActivity && role === "assistant")) {
    acc.rateLimited = false;
    return;
  }
  if (recordTypeCandidates(record).some((type) => ERROR_RECORD_TYPE_RE.test(type))) {
    acc.rateLimited = false;
  }
}

export function foldTranscriptRecords(
  acc: TranscriptSessionAccumulator,
  records: readonly Readonly<Record<string, unknown>>[],
): void {
  for (const record of records) {
    acc.recordCount += 1;

    const sid = asString(record.sessionId) ?? asString(record.session_id) ?? asString(record.id);
    if (sid && acc.sessionId === acc.fallbackSessionId) acc.sessionId = sid;

    const nativeId = asString(record.nativeSessionId) ?? asString(record.native_session_id);
    if (nativeId && !acc.nativeSessionId) acc.nativeSessionId = nativeId;

    const uuid = asString(record.sessionUuid) ?? asString(record.session_uuid) ?? asString(record.uuid);
    if (uuid && !acc.sessionUuid) acc.sessionUuid = uuid;

    const parent =
      asString(record.parentSessionId)
      ?? asString(record.parent_session_id)
      ?? asString(record.parentUuid);
    if (parent && !acc.parentSessionId && parent !== acc.sessionId) acc.parentSessionId = parent;

    const recTitle = asString(record.title) ?? asString(record.summary) ?? asString(record.sessionTitle);
    if (recTitle && !acc.title) acc.title = recTitle;

    const cwd = normalizeLocalWorkspacePath(
      asString(record.cwd)
      ?? asString(record.workspacePath)
      ?? asString(record.workspace)
      ?? asString(record.projectPath),
    );
    if (cwd && !acc.workspacePath) acc.workspacePath = cwd;

    const msgObj = asRecord(record.message);
    const recModel = asString(record.model) ?? asString(msgObj?.model);
    if (recModel) acc.model = recModel;

    if (record.status !== undefined) acc.rawStatus = record.status;

    const role = (asString(record.role) ?? asString(msgObj?.role) ?? asString(record.type) ?? "").toLowerCase();
    const text = extractTextContent(msgObj?.content ?? record.content ?? record.text ?? record.prompt ?? record.output);
    const hasAssistantActivity =
      Boolean(text) || Array.isArray(msgObj?.content) || record.usage !== undefined;

    const approval = extractPendingApproval(record);
    if (approval) {
      acc.hasPendingQuestion = true;
      acc.pendingApprovalTool = approval.toolName;
      acc.pendingApprovalTarget = approval.target;
    } else if (
      acc.hasPendingQuestion
      && recordClearsPendingApproval(record, role, Boolean(text))
    ) {
      acc.hasPendingQuestion = false;
      acc.pendingApprovalTool = undefined;
      acc.pendingApprovalTarget = undefined;
    }
    applyRateLimitSignal(acc, record, role, text, hasAssistantActivity);

    const ts =
      asEpochMs(record.timestamp)
      ?? asEpochMs(record.createdAt)
      ?? asEpochMs(record.created_at)
      ?? asEpochMs(record.time)
      ?? asEpochMs(record.ts);
    if (ts !== undefined) {
      addEventTimestamp(acc.rawIntervals, ts);
      if (ts < acc.startedAtEpochMs) acc.startedAtEpochMs = ts;
      if (ts > acc.lastActiveAtEpochMs) acc.lastActiveAtEpochMs = ts;
    }

    const cumulativeObj = asRecord(record.cumulativeUsage);
    const usage: TokenUsage = cumulativeObj
      ? Object.freeze({})
      : extractTokenUsageFromRecord(record);
    if (cumulativeObj) {
      const cumUsage = extractTokenUsageFromRecord({ usage: cumulativeObj });
      if (cumUsage.totalTokens !== undefined) {
        acc.cumCount += 1;
        if (cumUsage.inputTokens !== undefined) {
          acc.maxIn = acc.maxIn === undefined ? cumUsage.inputTokens : Math.max(acc.maxIn, cumUsage.inputTokens);
        }
        if (cumUsage.outputTokens !== undefined) {
          acc.maxOut = acc.maxOut === undefined ? cumUsage.outputTokens : Math.max(acc.maxOut, cumUsage.outputTokens);
        }
        if (cumUsage.cacheReadTokens !== undefined) {
          acc.maxCacheRead =
            acc.maxCacheRead === undefined
              ? cumUsage.cacheReadTokens
              : Math.max(acc.maxCacheRead, cumUsage.cacheReadTokens);
        }
        if (cumUsage.cacheWriteTokens !== undefined) {
          acc.maxCacheWrite =
            acc.maxCacheWrite === undefined
              ? cumUsage.cacheWriteTokens
              : Math.max(acc.maxCacheWrite, cumUsage.cacheWriteTokens);
        }
        acc.maxTotal = acc.maxTotal === undefined ? cumUsage.totalTokens : Math.max(acc.maxTotal, cumUsage.totalTokens);
      }
    } else if (usage.totalTokens !== undefined) {
      acc.usageCount += 1;
      if (usage.inputTokens !== undefined) {
        acc.hasIn = true;
        acc.sumIn += usage.inputTokens;
      }
      if (usage.outputTokens !== undefined) {
        acc.hasOut = true;
        acc.sumOut += usage.outputTokens;
      }
      if (usage.cacheReadTokens !== undefined) {
        acc.hasCacheRead = true;
        acc.sumCacheRead += usage.cacheReadTokens;
      }
      if (usage.cacheWriteTokens !== undefined) {
        acc.hasCacheWrite = true;
        acc.sumCacheWrite += usage.cacheWriteTokens;
      }
      acc.sumTotal += usage.totalTokens;
    }

    // Extract tool calls
    const toolName = isApprovalRequestRecord(record)
      ? undefined
      : asString(record.tool) ?? asString(record.toolName) ?? asString(record.tool_name);
    if (toolName) {
      const explicitSummary = asString(record.toolSummary);
      const rawToolInput = record.toolInput ?? record.tool_input ?? record.arguments ?? record.input;
      const summary = explicitSummary
        ? redactAndBoundSummary(explicitSummary)
        : summarizeToolInput(rawToolInput);
      const tc: CollectedToolCall = Object.freeze({
        name: toolName,
        ...(summary ? { summary } : {}),
        ...(ts !== undefined ? { timestampEpochMs: ts } : {}),
        ...(record.isError === true || record.failed === true ? { failed: true } : {}),
      });
      acc.allToolCalls.push(tc);
      acc.currentRoundTools.push(tc);
      acc.toolCallCount += 1;
      acc.currentAction = formatCurrentAction(toolName, summary);
      applyToolProgress(acc, toolName, rawToolInput);
    }
    if (Array.isArray(record.tool_calls)) {
      for (const rawTc of record.tool_calls) {
        const tcRec = asRecord(rawTc);
        const tcName = asString(tcRec?.name) ?? asString(asRecord(tcRec?.function)?.name);
        if (!tcName) continue;
        const rawToolInput =
          tcRec?.args ?? tcRec?.arguments ?? tcRec?.input ?? asRecord(tcRec?.function)?.arguments;
        const summary = summarizeToolInput(rawToolInput);
        const tc: CollectedToolCall = Object.freeze({
          name: tcName,
          ...(summary ? { summary } : {}),
          ...(ts !== undefined ? { timestampEpochMs: ts } : {}),
        });
        acc.allToolCalls.push(tc);
        acc.currentRoundTools.push(tc);
        acc.toolCallCount += 1;
        acc.currentAction = formatCurrentAction(tcName, summary);
        applyToolProgress(acc, tcName, rawToolInput);
      }
    }
    if (Array.isArray(msgObj?.content)) {
      for (const block of msgObj.content) {
        const b = asRecord(block);
        if (b?.type === "tool_use" && asString(b.name)) {
          const blockToolName = asString(b.name)!;
          const summary = summarizeToolInput(b.input);
          const tc: CollectedToolCall = Object.freeze({
            name: blockToolName,
            ...(summary ? { summary } : {}),
            ...(ts !== undefined ? { timestampEpochMs: ts } : {}),
          });
          acc.allToolCalls.push(tc);
          acc.currentRoundTools.push(tc);
          acc.toolCallCount += 1;
          acc.currentAction = formatCurrentAction(blockToolName, summary);
          applyToolProgress(acc, blockToolName, b.input);
        }
      }
    }

    if (role === "user" || role === "human" || role === "prompt") {
      if (text) {
        acc.userPromptCount += 1;
        const rawCleanPrompt = sanitizeSessionTitle(text) || text;
        const cleanPrompt =
          rawCleanPrompt.length > MAX_RETAINED_PROMPT_CHARS
            ? detachSlicedString(rawCleanPrompt.slice(0, MAX_RETAINED_PROMPT_CHARS))
            : text.length >= 1_024
              ? detachSlicedString(rawCleanPrompt)
              : rawCleanPrompt;
        if (!acc.firstPrompt) acc.firstPrompt = cleanPrompt;
        if (acc.currentPrompt) {
          acc.rounds.push(
            Object.freeze({
              roundNumber: acc.rounds.length + 1,
              userPrompt: acc.currentPrompt,
              taskSummary: summarizeText(acc.currentPrompt, 48),
              conclusion: "",
              ...(acc.currentRoundStart !== undefined ? { startedAtEpochMs: acc.currentRoundStart } : {}),
              ...(ts !== undefined ? { endedAtEpochMs: ts } : {}),
              toolCalls: Object.freeze(acc.currentRoundTools),
            }),
          );
        }
        acc.currentPrompt = cleanPrompt;
        acc.currentRoundStart = ts;
        acc.currentRoundTools = [];
      }
    } else if (role === "assistant" || role === "model" || role === "response") {
      if (text || usage.totalTokens !== undefined) {
        const promptForRound = acc.currentPrompt ?? acc.firstPrompt ?? acc.title ?? "";
        const boundedReply =
          text && text.length > MAX_RETAINED_REPLY_CHARS
            ? detachSlicedString(text.slice(0, MAX_RETAINED_REPLY_CHARS))
            : text;
        acc.rounds.push(
          Object.freeze({
            roundNumber: acc.rounds.length + 1,
            userPrompt: promptForRound,
            taskSummary: summarizeText(sanitizeSessionTitle(promptForRound) || "Agent turn", 48),
            conclusion: summarizeText(text || "Completed step", 96),
            ...(boundedReply ? { assistantReply: boundedReply } : {}),
            ...(acc.currentRoundStart !== undefined ? { startedAtEpochMs: acc.currentRoundStart } : {}),
            ...(ts !== undefined ? { endedAtEpochMs: ts } : {}),
            ...(usage.totalTokens !== undefined ? { tokens: usage.totalTokens } : {}),
            toolCalls: Object.freeze(acc.currentRoundTools),
          }),
        );
        // Release full reply text on older historical rounds beyond the recent window so long sessions stay compact
        if (acc.rounds.length > MAX_RETAINED_REPLIES_PER_SESSION) {
          const trimIdx = acc.rounds.length - MAX_RETAINED_REPLIES_PER_SESSION - 1;
          const oldRound = acc.rounds[trimIdx];
          if (oldRound?.assistantReply) {
            const { assistantReply: _dropped, ...compactRound } = oldRound;
            acc.rounds[trimIdx] = Object.freeze(compactRound);
          }
        }
        acc.currentPrompt = undefined;
        acc.currentRoundStart = undefined;
        acc.currentRoundTools = [];
      }
    }
  }
}

export function finalizeTranscriptAccumulator(
  acc: TranscriptSessionAccumulator,
  fileMtimeMs: number,
  nowEpochMs: number,
  overrides?: TranscriptMetadataOverrides,
): CollectedSession | undefined {
  if (acc.recordCount === 0 && !overrides) return undefined;

  const startedAtEpochMs = Number.isFinite(acc.startedAtEpochMs) ? acc.startedAtEpochMs : fileMtimeMs;
  const lastActiveAtEpochMs =
    acc.lastActiveAtEpochMs > 0 ? acc.lastActiveAtEpochMs : Math.max(startedAtEpochMs, fileMtimeMs);

  const rounds: readonly CollectedRound[] = acc.currentPrompt
    ? Object.freeze([
        ...acc.rounds,
        Object.freeze({
          roundNumber: acc.rounds.length + 1,
          userPrompt: acc.currentPrompt,
          taskSummary: summarizeText(acc.currentPrompt, 48),
          conclusion: "",
          ...(acc.currentRoundStart !== undefined ? { startedAtEpochMs: acc.currentRoundStart } : {}),
          ...(acc.lastActiveAtEpochMs > 0 ? { endedAtEpochMs: acc.lastActiveAtEpochMs } : {}),
          toolCalls: Object.freeze(acc.currentRoundTools.slice()),
        }),
      ])
    : Object.freeze(acc.rounds.slice());

  const intervals: readonly TimeRangeInterval[] =
    acc.rawIntervals.length > 0
      ? mergeTimeIntervals(
          acc.rawIntervals.map((iv) =>
            Object.freeze({
              startMs: iv.startMs,
              endMs: Math.max(iv.startMs + MIN_BURST_MS, iv.endMs),
            }),
          ),
        )
      : clusterActiveIntervals([startedAtEpochMs, lastActiveAtEpochMs]);

  const activeMinutes = Math.max(1, sumUnionMinutes(intervals));
  const effectiveTitleRaw = overrides?.title ?? acc.title;
  const cleanTitle = effectiveTitleRaw ? sanitizeSessionTitle(effectiveTitleRaw) : "";
  const resolvedTitle = cleanTitle || (acc.firstPrompt ? summarizeText(acc.firstPrompt, 56) : acc.sessionId);
  const workspacePath = overrides?.workspacePath ?? acc.workspacePath;
  const projectName = projectNameFromPath(workspacePath);
  const parentSessionId =
    (overrides?.parentSessionId && overrides.parentSessionId !== acc.sessionId
      ? overrides.parentSessionId
      : undefined)
    ?? acc.parentSessionId;
  const effectiveRawStatus = acc.rawStatus !== undefined ? acc.rawStatus : overrides?.defaultRawStatus;
  const normalizedStatus = normalizeSessionStatus(
    effectiveRawStatus,
    lastActiveAtEpochMs,
    nowEpochMs,
    acc.hasPendingQuestion,
  );
  const status: SessionStatus =
    acc.rateLimited && normalizedStatus !== "waiting-reply" ? "rate-limited" : normalizedStatus;

  const progress = buildSessionProgressSnapshot(acc);

  const finalUsage: TokenUsage =
    acc.usageCount > 0
      ? Object.freeze({
          ...(acc.hasIn ? { inputTokens: acc.sumIn } : {}),
          ...(acc.hasOut ? { outputTokens: acc.sumOut } : {}),
          ...(acc.hasCacheRead ? { cacheReadTokens: acc.sumCacheRead } : {}),
          ...(acc.hasCacheWrite ? { cacheWriteTokens: acc.sumCacheWrite } : {}),
          totalTokens: acc.sumTotal,
        })
      : acc.cumCount > 0
        ? Object.freeze({
            ...(acc.maxIn !== undefined ? { inputTokens: acc.maxIn } : {}),
            ...(acc.maxOut !== undefined ? { outputTokens: acc.maxOut } : {}),
            ...(acc.maxCacheRead !== undefined ? { cacheReadTokens: acc.maxCacheRead } : {}),
            ...(acc.maxCacheWrite !== undefined ? { cacheWriteTokens: acc.maxCacheWrite } : {}),
            ...(acc.maxTotal !== undefined ? { totalTokens: acc.maxTotal } : {}),
          })
        : Object.freeze({});

  return Object.freeze({
    sessionId: acc.sessionId,
    provider: acc.provider,
    ...(acc.nativeSessionId ? { nativeSessionId: acc.nativeSessionId } : {}),
    ...(acc.sessionUuid ? { sessionUuid: acc.sessionUuid } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(acc.isContainerAggregator ? { isContainerAggregator: true } : {}),
    title: resolvedTitle,
    ...(acc.firstPrompt ? { firstPrompt: acc.firstPrompt } : {}),
    ...(projectName ? { projectName } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(acc.model ? { model: acc.model } : {}),
    status,
    startedAtEpochMs,
    lastActiveAtEpochMs,
    activeMinutes,
    ...(intervals.length > 0 ? { intervals } : {}),
    usage: finalUsage,
    rounds,
    toolCalls: Object.freeze(acc.allToolCalls.slice()),
    ...(progress ? { progress } : {}),
    ...(acc.toolCallCount > 0 ? { toolCallCount: acc.toolCallCount } : {}),
    ...(acc.userPromptCount > 0 ? { userPromptCount: acc.userPromptCount } : {}),
    sourcePath: acc.filePath,
  });
}

function buildSessionProgressSnapshot(
  acc: TranscriptSessionAccumulator,
): SessionProgressSnapshot | undefined {
  const hasSteps = acc.completedSteps !== undefined || acc.totalSteps !== undefined;
  const hasApproval = acc.pendingApprovalTool !== undefined;
  const hasAction = acc.currentAction !== undefined && acc.currentAction.length > 0;
  const hasCounts = acc.toolCallCount > 0 || acc.userPromptCount > 0;
  if (!hasSteps && !hasApproval && !hasAction && !hasCounts) return undefined;
  return Object.freeze({
    ...(acc.completedSteps !== undefined ? { completedSteps: acc.completedSteps } : {}),
    ...(acc.totalSteps !== undefined ? { totalSteps: acc.totalSteps } : {}),
    ...(acc.currentAction !== undefined && acc.currentAction.length > 0
      ? { currentAction: acc.currentAction }
      : {}),
    ...(acc.pendingApprovalTool !== undefined ? { pendingApprovalTool: acc.pendingApprovalTool } : {}),
    ...(acc.pendingApprovalTarget !== undefined ? { pendingApprovalTarget: acc.pendingApprovalTarget } : {}),
    ...(acc.toolCallCount > 0 ? { toolCallCount: acc.toolCallCount } : {}),
    ...(acc.userPromptCount > 0 ? { userPromptCount: acc.userPromptCount } : {}),
  });
}

/**
 * Updates only `session.status` on a cached session when time advances past the running window,
 * returning the identical frozen reference with zero allocation when unchanged.
 */
export function refreshSessionStatusForNow(
  session: CollectedSession,
  nowEpochMs: number,
  rawStatus?: unknown,
  hasPendingQuestion = false,
): CollectedSession {
  // Never promote an inferred `"running"` status into an explicit `rawStatus` — keep exact
  // cold-scan threshold parity when `rawStatus === undefined`.
  const effectiveRawStatus =
    rawStatus !== undefined
      ? rawStatus
      : session.status === "running" || session.status === "completed"
        ? undefined
        : session.status;
  const nextStatus = normalizeSessionStatus(
    effectiveRawStatus,
    session.lastActiveAtEpochMs,
    nowEpochMs,
    hasPendingQuestion,
  );
  if (nextStatus === session.status) return session;
  return Object.freeze({ ...session, status: nextStatus });
}

export interface ScanJsonlSessionSpec {
  readonly provider: AgentProviderId;
  readonly fallbackSessionId: string;
  readonly isContainerAggregator?: boolean;
  readonly normalizeRecords?: (
    records: readonly Readonly<Record<string, unknown>>[],
  ) => readonly Readonly<Record<string, unknown>>[];
  readonly auxStamp?: string;
  readonly resolveOverrides?: () => Promise<TranscriptMetadataOverrides | undefined> | TranscriptMetadataOverrides | undefined;
}

/**
 * Incrementally scans a JSONL transcript file into a cached `CollectedSession`:
 * - Unchanged `(mtimeMs, sizeBytes, auxStamp)` -> O(1) cache hit with ZERO disk read / JSON.parse.
 * - Appended lines -> reads ONLY new bytes, normalizes ONLY delta lines, folds into compact
 *   `TranscriptSessionAccumulator`, and lets raw JSONL objects be GC'd immediately.
 */
export async function scanJsonlSessionIncremental(
  host: LocalHostPort,
  filePath: string,
  stat: HostFileStat,
  options: CollectorScanOptions,
  spec: ScanJsonlSessionSpec,
): Promise<CollectedSession | undefined> {
  const store = options.cursorStore instanceof IncrementalJsonlCursorStore ? options.cursorStore : undefined;
  const cached = store?.getSessionEntry(filePath);
  const auxMatches = cached !== undefined && cached.auxStamp === spec.auxStamp;

  const cursorAtEof = store?.get(filePath)?.byteOffset === stat.sizeBytes;
  if (
    cached
    && cursorAtEof
    && cached.mtimeMs === stat.mtimeMs
    && cached.sizeBytes === stat.sizeBytes
    && auxMatches
  ) {
    if (!cached.session) return undefined;
    const refreshed = refreshSessionStatusForNow(
      cached.session,
      options.nowEpochMs,
      cached.rawStatus,
      cached.hasPendingQuestion,
    );
    if (refreshed !== cached.session) {
      store!.setSessionEntry(filePath, { ...cached, session: refreshed });
    }
    return refreshed;
  }

  if (store) {
    const scanRes = await scanJsonlIncremental(host, filePath, store, {
      stat,
      retainRawRecords: false,
    });
    const prevAcc =
      !scanRes.truncated && cached?.accumulator
        ? (cached.accumulator as TranscriptSessionAccumulator)
        : undefined;
    const acc =
      prevAcc
      ?? createTranscriptAccumulator(
        spec.provider,
        filePath,
        spec.fallbackSessionId,
        spec.isContainerAggregator ?? false,
      );

    if (scanRes.records.length > 0) {
      const normalized = spec.normalizeRecords ? spec.normalizeRecords(scanRes.records) : scanRes.records;
      foldTranscriptRecords(acc, normalized);
    }

    const overrides = spec.resolveOverrides ? await spec.resolveOverrides() : undefined;
    const effectiveMtimeMs = scanRes.cursor?.mtimeMs ?? stat.mtimeMs;
    const effectiveSizeBytes = scanRes.cursor?.sizeBytes ?? stat.sizeBytes;
    const session = finalizeTranscriptAccumulator(acc, effectiveMtimeMs, options.nowEpochMs, overrides);
    const effectiveRawStatus = acc.rawStatus !== undefined ? acc.rawStatus : overrides?.defaultRawStatus;

    store.setSessionEntry(filePath, {
      mtimeMs: effectiveMtimeMs,
      sizeBytes: effectiveSizeBytes,
      ...(spec.auxStamp !== undefined ? { auxStamp: spec.auxStamp } : {}),
      ...(session ? { session } : {}),
      accumulator: acc,
      rawStatus: effectiveRawStatus,
      hasPendingQuestion: acc.hasPendingQuestion,
    });
    return session;
  }

  // Fallback when caller does not supply an IncrementalJsonlCursorStore
  const text = await host.readText(filePath);
  if (!text) return undefined;
  const raw = parseJsonlText(text);
  const normalized = spec.normalizeRecords ? spec.normalizeRecords(raw) : raw;
  const overrides = spec.resolveOverrides ? await spec.resolveOverrides() : undefined;
  const acc = createTranscriptAccumulator(
    spec.provider,
    filePath,
    spec.fallbackSessionId,
    spec.isContainerAggregator ?? false,
  );
  foldTranscriptRecords(acc, normalized);
  return finalizeTranscriptAccumulator(acc, stat.mtimeMs, options.nowEpochMs, overrides);
}

/**
 * Parses a sequence of structured JSONL/JSON event records into a normalized `CollectedSession`.
 * Handles Claude Code, Codex, Antigravity, Hermes, DeepSeek, MiniMax, QwenWork, Qoder, WorkBuddy,
 * Kimi, Doubao, T3 Code, Orca, Trae, and generic ACP JSONL transcripts cleanly.
 */
export function buildSessionFromTranscriptRecords(
  provider: AgentProviderId,
  filePath: string,
  fallbackSessionId: string,
  records: readonly Readonly<Record<string, unknown>>[],
  fileMtimeMs: number,
  nowEpochMs: number,
  isContainerAggregator = false,
): CollectedSession | undefined {
  if (records.length === 0) return undefined;
  const acc = createTranscriptAccumulator(provider, filePath, fallbackSessionId, isContainerAggregator);
  foldTranscriptRecords(acc, records);
  return finalizeTranscriptAccumulator(acc, fileMtimeMs, nowEpochMs);
}

export interface FlatRecordProgressFields {
  readonly progress?: SessionProgressSnapshot;
  readonly toolCallCount?: number;
  readonly userPromptCount?: number;
  readonly rateLimited: boolean;
}

/**
 * Reads live progress counters / approval fields / rate-limit state from flat JSON or SQLite rows
 * (OpenCode message counts, Qoder/WorkBuddy session docs, Orca records) so all collectors share one
 * normalized `SessionProgressSnapshot` shape.
 */
export function extractProgressFromFlatRecord(
  rec: Readonly<Record<string, unknown>>,
): FlatRecordProgressFields {
  const completedSteps = asNonNegativeNumber(rec.completedSteps ?? rec.completed_steps);
  const totalSteps = asNonNegativeNumber(rec.totalSteps ?? rec.total_steps);
  const currentAction = asString(rec.currentAction ?? rec.current_action);
  const pendingApprovalTool = asString(rec.pendingApprovalTool ?? rec.pending_approval_tool);
  const pendingApprovalTarget = asString(rec.pendingApprovalTarget ?? rec.pending_approval_target);
  const toolCallCount = asNonNegativeNumber(
    rec.toolCallCount ?? rec.tool_call_count ?? rec.toolCallsCount ?? rec.tool_calls_count,
  );
  const userPromptCount = asNonNegativeNumber(
    rec.userPromptCount ?? rec.user_prompt_count ?? rec.promptCount ?? rec.prompt_count,
  );
  const statusText = asString(rec.status);
  const errorText = [statusText, asString(rec.error), asString(rec.errorMessage), asString(rec.error_message)]
    .filter((v): v is string => v !== undefined)
    .join(" ");
  const rateLimited =
    rec.rateLimited === true
    || rec.rate_limited === true
    || isRateLimitErrorText(errorText);

  const hasProgress =
    completedSteps !== undefined
    || totalSteps !== undefined
    || currentAction !== undefined
    || pendingApprovalTool !== undefined
    || (toolCallCount !== undefined && toolCallCount > 0)
    || (userPromptCount !== undefined && userPromptCount > 0);

  return Object.freeze({
    ...(hasProgress
      ? {
          progress: Object.freeze({
            ...(completedSteps !== undefined ? { completedSteps } : {}),
            ...(totalSteps !== undefined ? { totalSteps } : {}),
            ...(currentAction !== undefined ? { currentAction } : {}),
            ...(pendingApprovalTool !== undefined ? { pendingApprovalTool } : {}),
            ...(pendingApprovalTarget !== undefined ? { pendingApprovalTarget } : {}),
            ...(toolCallCount !== undefined && toolCallCount > 0 ? { toolCallCount } : {}),
            ...(userPromptCount !== undefined && userPromptCount > 0 ? { userPromptCount } : {}),
          }),
        }
      : {}),
    ...(toolCallCount !== undefined && toolCallCount > 0 ? { toolCallCount } : {}),
    ...(userPromptCount !== undefined && userPromptCount > 0 ? { userPromptCount } : {}),
    rateLimited,
  });
}

export function buildSessionFromJsonDocument(
  provider: AgentProviderId,
  filePath: string,
  fallbackSessionId: string,
  rawText: string,
  fileMtimeMs: number,
  nowEpochMs: number,
  isContainerAggregator = false,
  normalizeRecords?: (
    records: readonly Readonly<Record<string, unknown>>[],
  ) => readonly Readonly<Record<string, unknown>>[],
): CollectedSession | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }

  if (Array.isArray(parsed)) {
    const records = parsed.map(asRecord).filter((r): r is Readonly<Record<string, unknown>> => r !== undefined);
    return buildSessionFromTranscriptRecords(
      provider,
      filePath,
      fallbackSessionId,
      normalizeRecords ? normalizeRecords(records) : records,
      fileMtimeMs,
      nowEpochMs,
      isContainerAggregator,
    );
  }

  const root = asRecord(parsed);
  if (!root) return undefined;

  const messagesRaw =
    (Array.isArray(root.messages) ? root.messages : undefined)
    ?? (Array.isArray(root.turns) ? root.turns : undefined)
    ?? (Array.isArray(root.history) ? root.history : undefined)
    ?? (Array.isArray(root.events) ? root.events : undefined);

  const syntheticMeta: Record<string, unknown> = {
    ...(root.sessionId ?? root.session_id ?? root.id
      ? { sessionId: root.sessionId ?? root.session_id ?? root.id }
      : {}),
    ...(root.nativeSessionId ?? root.native_session_id
      ? { nativeSessionId: root.nativeSessionId ?? root.native_session_id }
      : {}),
    ...(root.sessionUuid ?? root.uuid ? { sessionUuid: root.sessionUuid ?? root.uuid } : {}),
    ...(root.parentSessionId ?? root.parent_session_id
      ? { parentSessionId: root.parentSessionId ?? root.parent_session_id }
      : {}),
    ...(root.title ?? root.name ? { title: root.title ?? root.name } : {}),
    ...(root.cwd ?? root.workspacePath ?? root.workspace ?? root.projectPath
      ? { cwd: root.cwd ?? root.workspacePath ?? root.workspace ?? root.projectPath }
      : {}),
    ...(root.model ? { model: root.model } : {}),
    ...(root.status ? { status: root.status } : {}),
    ...(root.createdAt ?? root.startedAt ?? root.created_at
      ? { timestamp: root.createdAt ?? root.startedAt ?? root.created_at }
      : {}),
    ...(root.usage ? { usage: root.usage } : {}),
  };

  if (messagesRaw && messagesRaw.length > 0) {
    const messageRecords = messagesRaw
      .map(asRecord)
      .filter((r): r is Readonly<Record<string, unknown>> => r !== undefined);
    const normalizedMessages = normalizeRecords ? normalizeRecords(messageRecords) : messageRecords;
    const records: Readonly<Record<string, unknown>>[] = [syntheticMeta, ...normalizedMessages];
    if (root.updatedAt ?? root.lastActiveAt ?? root.updated_at) {
      records.push({ timestamp: root.updatedAt ?? root.lastActiveAt ?? root.updated_at });
    }
    return buildSessionFromTranscriptRecords(
      provider,
      filePath,
      fallbackSessionId,
      records,
      fileMtimeMs,
      nowEpochMs,
      isContainerAggregator,
    );
  }

  // Flat session metadata JSON object
  const startedAt = asEpochMs(root.startedAt ?? root.createdAt ?? root.created_at) ?? fileMtimeMs;
  const lastActiveAt =
    asEpochMs(root.lastActiveAt ?? root.lastUpdatedAt ?? root.updatedAt ?? root.updated_at)
    ?? Math.max(startedAt, fileMtimeMs);
  const rawFirstPrompt = asString(root.firstPrompt ?? root.prompt ?? root.userPrompt);
  const firstPrompt = rawFirstPrompt ? (sanitizeSessionTitle(rawFirstPrompt) || rawFirstPrompt) : undefined;
  const rawTitle = asString(root.title ?? root.name ?? root.subtitle);
  const cleanTitle = rawTitle ? sanitizeSessionTitle(rawTitle) : "";
  const title = cleanTitle || (firstPrompt ? summarizeText(firstPrompt, 56) : fallbackSessionId);
  const workspacePath = normalizeLocalWorkspacePath(
    asString(root.workspacePath ?? root.workspaceUri ?? root.cwd ?? root.workspace ?? root.projectPath),
  );
  const projectName = asString(root.projectName) ?? projectNameFromPath(workspacePath);
  const usage = extractTokenUsageFromRecord(root);
  const sid = asString(root.sessionId ?? root.session_id ?? root.composerId ?? root.id) ?? fallbackSessionId;
  const nativeSessionId = asString(root.nativeSessionId ?? root.native_session_id);
  const sessionUuid = asString(root.sessionUuid ?? root.uuid);
  const parentSessionId = asString(root.parentSessionId ?? root.parent_session_id);
  const model = asString(root.model);
  const activeMinutes =
    asNumber(root.activeMinutes) ?? Math.max(1, Math.round((lastActiveAt - startedAt) / 60_000));
  const flatProgress = extractProgressFromFlatRecord(root);
  const normalizedStatus = normalizeSessionStatus(root.status, lastActiveAt, nowEpochMs);
  const status: SessionStatus =
    flatProgress.rateLimited && normalizedStatus !== "waiting-reply" ? "rate-limited" : normalizedStatus;

  return Object.freeze({
    sessionId: sid,
    provider,
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(sessionUuid ? { sessionUuid } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(isContainerAggregator ? { isContainerAggregator: true } : {}),
    title,
    ...(firstPrompt ? { firstPrompt } : {}),
    ...(projectName ? { projectName } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(model ? { model } : {}),
    status,
    startedAtEpochMs: startedAt,
    lastActiveAtEpochMs: lastActiveAt,
    activeMinutes,
    usage,
    ...(flatProgress.progress ? { progress: flatProgress.progress } : {}),
    ...(flatProgress.toolCallCount !== undefined ? { toolCallCount: flatProgress.toolCallCount } : {}),
    ...(flatProgress.userPromptCount !== undefined ? { userPromptCount: flatProgress.userPromptCount } : {}),
    rounds: firstPrompt
      ? Object.freeze([
          Object.freeze({
            roundNumber: 1,
            userPrompt: firstPrompt,
            taskSummary: summarizeText(firstPrompt, 48),
            conclusion: summarizeText(asString(root.conclusion ?? root.summary) ?? "", 96),
            startedAtEpochMs: startedAt,
            endedAtEpochMs: lastActiveAt,
            ...(usage.totalTokens !== undefined ? { tokens: usage.totalTokens } : {}),
            toolCalls: Object.freeze([]),
          }),
        ])
      : Object.freeze([]),
    toolCalls: Object.freeze([]),
    sourcePath: filePath,
  });
}

export function buildSessionFromSqliteRow(
  provider: AgentProviderId,
  dbPath: string,
  row: Readonly<Record<string, unknown>>,
  nowEpochMs: number,
  isContainerAggregator = false,
): CollectedSession | undefined {
  const sid = asString(row.session_id ?? row.sessionId ?? row.id);
  if (!sid) return undefined;
  const startedAt = asEpochMs(row.started_at ?? row.created_at ?? row.createdAt ?? row.time_created) ?? nowEpochMs - 60_000;
  const lastActiveAt = asEpochMs(row.updated_at ?? row.last_active_at ?? row.updatedAt ?? row.time_updated) ?? startedAt;
  const workspacePath = normalizeLocalWorkspacePath(
    asString(row.cwd ?? row.workspace_path ?? row.workspacePath ?? row.directory ?? row.project_path),
  );
  const projectName = asString(row.project_name ?? row.projectName) ?? projectNameFromPath(workspacePath);
  const rawFirstPrompt = asString(row.first_prompt ?? row.firstPrompt ?? row.prompt);
  const firstPrompt = rawFirstPrompt ? (sanitizeSessionTitle(rawFirstPrompt) || rawFirstPrompt) : undefined;
  const rawTitle = asString(row.title ?? row.name);
  const cleanTitle = rawTitle ? sanitizeSessionTitle(rawTitle) : "";
  const title = cleanTitle || (firstPrompt ? summarizeText(firstPrompt, 56) : sid);
  const nativeSessionId = asString(row.native_session_id ?? row.nativeSessionId ?? row.underlying_session_id);
  const parentSessionId = asString(row.parent_session_id ?? row.parentSessionId ?? row.parent_id);
  const model = asString(row.model);
  const usage = extractTokenUsageFromRecord(row);
  const activeMinutes =
    asNumber(row.active_minutes ?? row.activeMinutes) ?? Math.max(1, Math.round((lastActiveAt - startedAt) / 60_000));
  const flatProgress = extractProgressFromFlatRecord(row);
  const normalizedStatus = normalizeSessionStatus(row.status, lastActiveAt, nowEpochMs);
  const status: SessionStatus =
    flatProgress.rateLimited && normalizedStatus !== "waiting-reply" ? "rate-limited" : normalizedStatus;

  return Object.freeze({
    sessionId: sid,
    provider,
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(isContainerAggregator ? { isContainerAggregator: true } : {}),
    title,
    ...(firstPrompt ? { firstPrompt } : {}),
    ...(projectName ? { projectName } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(model ? { model } : {}),
    status,
    startedAtEpochMs: startedAt,
    lastActiveAtEpochMs: lastActiveAt,
    activeMinutes,
    usage,
    ...(flatProgress.progress ? { progress: flatProgress.progress } : {}),
    ...(flatProgress.toolCallCount !== undefined ? { toolCallCount: flatProgress.toolCallCount } : {}),
    ...(flatProgress.userPromptCount !== undefined ? { userPromptCount: flatProgress.userPromptCount } : {}),
    rounds: firstPrompt
      ? Object.freeze([
          Object.freeze({
            roundNumber: 1,
            userPrompt: firstPrompt,
            taskSummary: summarizeText(firstPrompt, 48),
            conclusion: summarizeText(asString(row.summary ?? row.conclusion) ?? "", 96),
            startedAtEpochMs: startedAt,
            endedAtEpochMs: lastActiveAt,
            ...(usage.totalTokens !== undefined ? { tokens: usage.totalTokens } : {}),
            toolCalls: Object.freeze([]),
          }),
        ])
      : Object.freeze([]),
    toolCalls: Object.freeze([]),
    sourcePath: dbPath,
  });
}

export interface DirectoryCollectorSpec {
  readonly catalog: ProviderCatalogEntry;
  readonly resolveRoots: (host: LocalHostPort) => readonly string[];
  readonly extensions?: readonly string[];
  readonly maxDepth?: number;
  readonly fileFilter?: (filePath: string) => boolean;
  readonly normalizeRecords?: (
    records: readonly Readonly<Record<string, unknown>>[],
  ) => readonly Readonly<Record<string, unknown>>[];
}

/**
 * Scans a single `.json` session file with `(mtimeMs, sizeBytes, auxStamp)` parsed-session caching
 * in `IncrementalJsonlCursorStore`.
 */
export async function scanJsonSessionCached(
  host: LocalHostPort,
  filePath: string,
  stat: HostFileStat,
  options: CollectorScanOptions,
  spec: Readonly<{
    readonly provider: AgentProviderId;
    readonly fallbackSessionId: string;
    readonly isContainerAggregator?: boolean;
    readonly auxStamp?: string;
    readonly normalizeRecords?: (
      records: readonly Readonly<Record<string, unknown>>[],
    ) => readonly Readonly<Record<string, unknown>>[];
    readonly postProcess?: (session: CollectedSession) => Promise<CollectedSession> | CollectedSession;
  }>,
): Promise<CollectedSession | undefined> {
  const store = options.cursorStore instanceof IncrementalJsonlCursorStore ? options.cursorStore : undefined;
  const cached = store?.getSessionEntry(filePath);
  if (
    cached
    && cached.mtimeMs === stat.mtimeMs
    && cached.sizeBytes === stat.sizeBytes
    && cached.auxStamp === spec.auxStamp
  ) {
    if (!cached.session) return undefined;
    const refreshed = refreshSessionStatusForNow(
      cached.session,
      options.nowEpochMs,
      cached.rawStatus,
      cached.hasPendingQuestion,
    );
    if (refreshed !== cached.session) {
      store!.setSessionEntry(filePath, { ...cached, session: refreshed });
    }
    return refreshed;
  }

  const text = await host.readText(filePath);
  if (!text) {
    store?.setSessionEntry(filePath, {
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.sizeBytes,
      ...(spec.auxStamp !== undefined ? { auxStamp: spec.auxStamp } : {}),
    });
    return undefined;
  }

  let session = buildSessionFromJsonDocument(
    spec.provider,
    filePath,
    spec.fallbackSessionId,
    text,
    stat.mtimeMs,
    options.nowEpochMs,
    spec.isContainerAggregator ?? false,
    spec.normalizeRecords,
  );
  if (session && spec.postProcess) {
    session = await spec.postProcess(session);
  }
  store?.setSessionEntry(filePath, {
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.sizeBytes,
    ...(spec.auxStamp !== undefined ? { auxStamp: spec.auxStamp } : {}),
    ...(session ? { session } : {}),
  });
  return session;
}

/**
 * Factory for clean, low-overhead file-based (JSONL + JSON) local agent collectors.
 */
export function createDirectorySessionCollector(spec: DirectoryCollectorSpec): AgentCollector {
  const extensions = spec.extensions ?? [".jsonl", ".json"];
  const maxDepth = spec.maxDepth ?? 6;

  return Object.freeze({
    catalog: spec.catalog,

    async detect(host: LocalHostPort): Promise<boolean> {
      for (const root of spec.resolveRoots(host)) {
        if (await host.pathExists(root)) return true;
      }
      return false;
    },

    async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
      const t0 = Date.now();
      const roots = spec.resolveRoots(host);
      const existingRoots: string[] = [];
      for (const root of roots) {
        if (await host.pathExists(root)) existingRoots.push(root);
      }
      if (existingRoots.length === 0) {
        return Object.freeze({
          provider: spec.catalog.id,
          installed: false,
          sessions: Object.freeze([]),
          scannedFiles: 0,
          durationMs: Date.now() - t0,
        });
      }

      const fileSet = new Set<string>();
      for (const root of existingRoots) {
        const stat = await host.stat(root);
        if (stat?.isFile) {
          fileSet.add(root);
        } else if (stat?.isDirectory) {
          const found = await host.listFilesRecursive(root, {
            extensions,
            maxDepth,
            ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
          });
          for (const filePath of found) fileSet.add(filePath);
        }
      }
      const files = spec.fileFilter ? [...fileSet].filter(spec.fileFilter) : [...fileSet];

      let scannedFiles = 0;
      const results = await mapWithConcurrency(files, 8, async (filePath) => {
        const stat = await host.stat(filePath);
        if (!stat || !stat.isFile || stat.sizeBytes === 0) return undefined;
        if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) return undefined;
        scannedFiles += 1;

        const base = host.basename(filePath).replace(/\.(jsonl|json)$/i, "");
        if (filePath.toLowerCase().endsWith(".jsonl")) {
          return scanJsonlSessionIncremental(host, filePath, stat, options, {
            provider: spec.catalog.id,
            fallbackSessionId: base,
            isContainerAggregator: spec.catalog.isContainerAggregator,
            ...(spec.normalizeRecords ? { normalizeRecords: spec.normalizeRecords } : {}),
          });
        }
        return scanJsonSessionCached(host, filePath, stat, options, {
          provider: spec.catalog.id,
          fallbackSessionId: base,
          isContainerAggregator: spec.catalog.isContainerAggregator,
          ...(spec.normalizeRecords ? { normalizeRecords: spec.normalizeRecords } : {}),
        });
      });

      const sessions = results.filter((s): s is CollectedSession => s !== undefined);

      return Object.freeze({
        provider: spec.catalog.id,
        installed: true,
        sessions: Object.freeze(sessions),
        scannedFiles,
        durationMs: Date.now() - t0,
      });
    },
  });
}

export interface SqliteCollectorSpec {
  readonly catalog: ProviderCatalogEntry;
  readonly resolveDbPaths: (host: LocalHostPort) => Promise<readonly string[]>;
  readonly queries: readonly SqliteCandidateQuery[];
  readonly fallbackJsonRoots?: (host: LocalHostPort) => readonly string[];
  readonly fallbackExtensions?: readonly string[];
}

export const DEFAULT_SQLITE_SESSION_QUERIES: readonly SqliteCandidateQuery[] = Object.freeze([
  Object.freeze({
    sql: "SELECT id, title, directory, cwd, workspace_path, model, status, time_created, time_updated, created_at, updated_at, input_tokens, output_tokens, cache_read_tokens, total_tokens, native_session_id, parent_id, first_prompt, summary FROM sessions ORDER BY updated_at DESC LIMIT 200",
  }),
  Object.freeze({
    sql: "SELECT id, title, directory, time_created, time_updated, parent_id FROM session ORDER BY time_updated DESC LIMIT 200",
  }),
  Object.freeze({
    sql: "SELECT * FROM sessions LIMIT 200",
  }),
  Object.freeze({
    sql: "SELECT * FROM conversations LIMIT 200",
  }),
]);

/**
 * Factory for read-only SQLite local agent collectors (OpenCode, TeleAgent, Cindy)
 * with graceful fallback if `node:sqlite` is unavailable or JSON sidecars exist.
 */
export function createSqliteSessionCollector(spec: SqliteCollectorSpec): AgentCollector {
  return Object.freeze({
    catalog: spec.catalog,

    async detect(host: LocalHostPort): Promise<boolean> {
      const dbPaths = await spec.resolveDbPaths(host);
      if (dbPaths.length > 0) return true;
      if (spec.fallbackJsonRoots) {
        for (const root of spec.fallbackJsonRoots(host)) {
          if (await host.pathExists(root)) return true;
        }
      }
      return false;
    },

    async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
      const t0 = Date.now();
      const dbPaths = await spec.resolveDbPaths(host);
      const sessions: CollectedSession[] = [];
      let scannedFiles = 0;
      let warning: string | undefined;
      const store = options.cursorStore instanceof IncrementalJsonlCursorStore ? options.cursorStore : undefined;

      for (const dbPath of dbPaths) {
        scannedFiles += 1;
        const dbStamp = store ? await statSqliteFileStamp(host, dbPath) : undefined;
        const cached = dbStamp ? store!.getSessionEntry(dbPath) : undefined;
        if (cached && dbStamp && cached.auxStamp === dbStamp.stamp && cached.sessions) {
          for (let i = 0; i < cached.sessions.length; i += 1) {
            const rawMeta = cached.sessionRawStatuses?.[i];
            const refreshed = refreshSessionStatusForNow(
              cached.sessions[i]!,
              options.nowEpochMs,
              rawMeta?.rawStatus,
              rawMeta?.hasPendingQuestion,
            );
            if (options.sinceEpochMs !== undefined && refreshed.lastActiveAtEpochMs < options.sinceEpochMs) {
              continue;
            }
            sessions.push(refreshed);
          }
          continue;
        }

        const result = await readSqliteRowsSafe(host, dbPath, spec.queries);
        if (!result.ok) {
          if (result.unavailable) warning = "node:sqlite unavailable in current runtime";
          continue;
        }
        const allBuilt: CollectedSession[] = [];
        const rawStatuses: Array<Readonly<{ readonly rawStatus?: unknown }>> = [];
        for (const row of result.rows) {
          const session = buildSessionFromSqliteRow(
            spec.catalog.id,
            dbPath,
            row,
            options.nowEpochMs,
            spec.catalog.isContainerAggregator,
          );
          if (!session) continue;
          allBuilt.push(session);
          rawStatuses.push(Object.freeze({ rawStatus: row.status }));
          if (options.sinceEpochMs !== undefined && session.lastActiveAtEpochMs < options.sinceEpochMs) {
            continue;
          }
          sessions.push(session);
        }
        if (store && dbStamp) {
          store.setSessionEntry(dbPath, {
            mtimeMs: dbStamp.effectiveMtimeMs,
            sizeBytes: dbStamp.stat.sizeBytes,
            auxStamp: dbStamp.stamp,
            sessions: Object.freeze(allBuilt),
            sessionRawStatuses: Object.freeze(rawStatuses),
          });
        }
      }

      if (sessions.length === 0 && spec.fallbackJsonRoots) {
        const jsonCollector = createDirectorySessionCollector({
          catalog: spec.catalog,
          resolveRoots: spec.fallbackJsonRoots,
          extensions: spec.fallbackExtensions ?? [".json", ".jsonl"],
        });
        const fallbackRes = await jsonCollector.scan(host, options);
        return Object.freeze({
          provider: spec.catalog.id,
          installed: dbPaths.length > 0 || fallbackRes.installed,
          sessions: fallbackRes.sessions,
          scannedFiles: scannedFiles + fallbackRes.scannedFiles,
          durationMs: Date.now() - t0,
          ...(warning ? { warning } : {}),
        });
      }

      return Object.freeze({
        provider: spec.catalog.id,
        installed: dbPaths.length > 0,
        sessions: Object.freeze(sessions),
        scannedFiles,
        durationMs: Date.now() - t0,
        ...(warning ? { warning } : {}),
      });
    },
  });
}
