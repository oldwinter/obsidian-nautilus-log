import { mergeTimeIntervals, sumUnionMinutes, type TimeRangeInterval } from "../../../core/metrics";
import { redactText } from "../../../core/redactor";
import type { AgentProviderId, SessionStatus, TokenUsage } from "../../../core/v2-types";
import type { LocalHostPort } from "../../host/host-port";
import type {
  AgentCollector,
  CollectedRound,
  CollectedSession,
  CollectedToolCall,
  CollectorScanOptions,
  CollectorScanResult,
  ProviderCatalogEntry,
} from "../collector-types";
import { readAllJsonlRecordsIncremental } from "../jsonl-cursor";
import { readSqliteRowsSafe, type SqliteCandidateQuery } from "../sqlite-reader";

const MAX_TOOL_SUMMARY_CHARS = 240;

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
        return redactText(trimmed).replace(/\s+/g, " ").trim().slice(0, MAX_TOOL_SUMMARY_CHARS);
      }
    } else {
      return redactText(trimmed).replace(/\s+/g, " ").trim().slice(0, MAX_TOOL_SUMMARY_CHARS);
    }
  }

  const rec = asRecord(normalized);
  if (!rec) {
    const fallback = typeof normalized === "string" ? normalized : JSON.stringify(normalized);
    if (!fallback) return undefined;
    return redactText(fallback).replace(/\s+/g, " ").trim().slice(0, MAX_TOOL_SUMMARY_CHARS);
  }

  const commandField =
    asString(rec.command)
    ?? asString(rec.cmd)
    ?? asString(rec.script)
    ?? asString(rec.code);
  if (commandField) {
    return redactText(commandField).replace(/\s+/g, " ").trim().slice(0, MAX_TOOL_SUMMARY_CHARS);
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
  const raw = parts.length > 0 ? parts.join(" ") : JSON.stringify(rec);
  if (!raw || raw === "{}") return undefined;
  return redactText(raw).replace(/\s+/g, " ").trim().slice(0, MAX_TOOL_SUMMARY_CHARS);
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
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(1, maxChars - 1))}…`;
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

  let sessionId = fallbackSessionId;
  let nativeSessionId: string | undefined;
  let sessionUuid: string | undefined;
  let parentSessionId: string | undefined;
  let title: string | undefined;
  let firstPrompt: string | undefined;
  let workspacePath: string | undefined;
  let model: string | undefined;
  let rawStatus: unknown;
  let hasPendingQuestion = false;
  let startedAtEpochMs = Number.POSITIVE_INFINITY;
  let lastActiveAtEpochMs = 0;

  const usages: TokenUsage[] = [];
  const cumulativeUsages: TokenUsage[] = [];
  const allToolCalls: CollectedToolCall[] = [];
  const rounds: CollectedRound[] = [];
  const eventTimestamps: number[] = [];

  let currentPrompt: string | undefined;
  let currentRoundStart: number | undefined;
  let currentRoundTools: CollectedToolCall[] = [];

  for (const record of records) {
    const sid = asString(record.sessionId) ?? asString(record.session_id) ?? asString(record.id);
    if (sid && sessionId === fallbackSessionId) sessionId = sid;

    const nativeId = asString(record.nativeSessionId) ?? asString(record.native_session_id);
    if (nativeId && !nativeSessionId) nativeSessionId = nativeId;

    const uuid = asString(record.sessionUuid) ?? asString(record.session_uuid) ?? asString(record.uuid);
    if (uuid && !sessionUuid) sessionUuid = uuid;

    const parent =
      asString(record.parentSessionId)
      ?? asString(record.parent_session_id)
      ?? asString(record.parentUuid);
    if (parent && !parentSessionId && parent !== sessionId) parentSessionId = parent;

    const recTitle = asString(record.title) ?? asString(record.summary) ?? asString(record.sessionTitle);
    if (recTitle && !title) title = recTitle;

    const cwd = normalizeLocalWorkspacePath(
      asString(record.cwd)
      ?? asString(record.workspacePath)
      ?? asString(record.workspace)
      ?? asString(record.projectPath),
    );
    if (cwd && !workspacePath) workspacePath = cwd;

    const msgObj = asRecord(record.message);
    const recModel = asString(record.model) ?? asString(msgObj?.model);
    if (recModel) model = recModel;

    if (record.status !== undefined) rawStatus = record.status;
    if (
      record.needsApproval === true
      || record.waitingForUser === true
      || record.type === "permission_request"
      || record.type === "approval_required"
    ) {
      hasPendingQuestion = true;
    }

    const ts =
      asEpochMs(record.timestamp)
      ?? asEpochMs(record.createdAt)
      ?? asEpochMs(record.created_at)
      ?? asEpochMs(record.time)
      ?? asEpochMs(record.ts);
    if (ts !== undefined) {
      eventTimestamps.push(ts);
      if (ts < startedAtEpochMs) startedAtEpochMs = ts;
      if (ts > lastActiveAtEpochMs) lastActiveAtEpochMs = ts;
    }

    const cumulativeObj = asRecord(record.cumulativeUsage);
    const usage: TokenUsage = cumulativeObj
      ? Object.freeze({})
      : extractTokenUsageFromRecord(record);
    if (cumulativeObj) {
      const cumUsage = extractTokenUsageFromRecord({ usage: cumulativeObj });
      if (cumUsage.totalTokens !== undefined) cumulativeUsages.push(cumUsage);
    } else if (usage.totalTokens !== undefined) {
      usages.push(usage);
    }

    // Extract tool calls
    const toolName = asString(record.tool) ?? asString(record.toolName) ?? asString(record.tool_name);
    if (toolName) {
      const explicitSummary = asString(record.toolSummary);
      const summary = explicitSummary
        ? redactText(explicitSummary).replace(/\s+/g, " ").trim().slice(0, MAX_TOOL_SUMMARY_CHARS)
        : summarizeToolInput(record.toolInput ?? record.arguments ?? record.input);
      const tc: CollectedToolCall = Object.freeze({
        name: toolName,
        ...(summary ? { summary } : {}),
        ...(ts !== undefined ? { timestampEpochMs: ts } : {}),
        ...(record.isError === true || record.failed === true ? { failed: true } : {}),
      });
      allToolCalls.push(tc);
      currentRoundTools.push(tc);
    }
    if (Array.isArray(record.tool_calls)) {
      for (const rawTc of record.tool_calls) {
        const tcRec = asRecord(rawTc);
        const tcName = asString(tcRec?.name) ?? asString(asRecord(tcRec?.function)?.name);
        if (!tcName) continue;
        const summary = summarizeToolInput(
          tcRec?.args ?? tcRec?.arguments ?? tcRec?.input ?? asRecord(tcRec?.function)?.arguments,
        );
        const tc: CollectedToolCall = Object.freeze({
          name: tcName,
          ...(summary ? { summary } : {}),
          ...(ts !== undefined ? { timestampEpochMs: ts } : {}),
        });
        allToolCalls.push(tc);
        currentRoundTools.push(tc);
      }
    }
    if (Array.isArray(msgObj?.content)) {
      for (const block of msgObj.content) {
        const b = asRecord(block);
        if (b?.type === "tool_use" && asString(b.name)) {
          const summary = summarizeToolInput(b.input);
          const tc: CollectedToolCall = Object.freeze({
            name: asString(b.name)!,
            ...(summary ? { summary } : {}),
            ...(ts !== undefined ? { timestampEpochMs: ts } : {}),
          });
          allToolCalls.push(tc);
          currentRoundTools.push(tc);
        }
      }
    }

    const role = (asString(record.role) ?? asString(msgObj?.role) ?? asString(record.type) ?? "").toLowerCase();
    const text = extractTextContent(msgObj?.content ?? record.content ?? record.text ?? record.prompt ?? record.output);

    if (role === "user" || role === "human" || role === "prompt") {
      if (text) {
        const cleanPrompt = sanitizeSessionTitle(text) || text;
        if (!firstPrompt) firstPrompt = cleanPrompt;
        if (currentPrompt) {
          // Close previous round without explicit assistant message
          rounds.push(
            Object.freeze({
              roundNumber: rounds.length + 1,
              userPrompt: currentPrompt,
              taskSummary: summarizeText(currentPrompt, 48),
              conclusion: "",
              ...(currentRoundStart !== undefined ? { startedAtEpochMs: currentRoundStart } : {}),
              ...(ts !== undefined ? { endedAtEpochMs: ts } : {}),
              toolCalls: Object.freeze(currentRoundTools),
            }),
          );
        }
        currentPrompt = cleanPrompt;
        currentRoundStart = ts;
        currentRoundTools = [];
      }
    } else if (role === "assistant" || role === "model" || role === "response") {
      if (text || usage.totalTokens !== undefined) {
        const promptForRound = currentPrompt ?? firstPrompt ?? title ?? "";
        rounds.push(
          Object.freeze({
            roundNumber: rounds.length + 1,
            userPrompt: promptForRound,
            taskSummary: summarizeText(sanitizeSessionTitle(promptForRound) || "Agent turn", 48),
            conclusion: summarizeText(text || "Completed step", 96),
            ...(text ? { assistantReply: text } : {}),
            ...(currentRoundStart !== undefined ? { startedAtEpochMs: currentRoundStart } : {}),
            ...(ts !== undefined ? { endedAtEpochMs: ts } : {}),
            ...(usage.totalTokens !== undefined ? { tokens: usage.totalTokens } : {}),
            toolCalls: Object.freeze(currentRoundTools),
          }),
        );
        currentPrompt = undefined;
        currentRoundStart = undefined;
        currentRoundTools = [];
      }
    }
  }

  if (currentPrompt) {
    rounds.push(
      Object.freeze({
        roundNumber: rounds.length + 1,
        userPrompt: currentPrompt,
        taskSummary: summarizeText(currentPrompt, 48),
        conclusion: "",
        ...(currentRoundStart !== undefined ? { startedAtEpochMs: currentRoundStart } : {}),
        ...(lastActiveAtEpochMs > 0 ? { endedAtEpochMs: lastActiveAtEpochMs } : {}),
        toolCalls: Object.freeze(currentRoundTools),
      }),
    );
  }

  if (!Number.isFinite(startedAtEpochMs)) startedAtEpochMs = fileMtimeMs;
  if (lastActiveAtEpochMs <= 0) lastActiveAtEpochMs = Math.max(startedAtEpochMs, fileMtimeMs);
  const intervals = clusterActiveIntervals(
    eventTimestamps.length > 0 ? eventTimestamps : [startedAtEpochMs, lastActiveAtEpochMs],
  );
  const activeMinutes = Math.max(1, sumUnionMinutes(intervals));
  const cleanTitle = title ? sanitizeSessionTitle(title) : "";
  const resolvedTitle = cleanTitle || (firstPrompt ? summarizeText(firstPrompt, 56) : sessionId);
  const projectName = projectNameFromPath(workspacePath);
  const status = normalizeSessionStatus(rawStatus, lastActiveAtEpochMs, nowEpochMs, hasPendingQuestion);

  const finalUsage =
    usages.length > 0
      ? sumTokenUsages(usages)
      : cumulativeUsages.length > 0
        ? maxTokenUsages(cumulativeUsages)
        : Object.freeze({});

  return Object.freeze({
    sessionId,
    provider,
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(sessionUuid ? { sessionUuid } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(isContainerAggregator ? { isContainerAggregator: true } : {}),
    title: resolvedTitle,
    ...(firstPrompt ? { firstPrompt } : {}),
    ...(projectName ? { projectName } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(model ? { model } : {}),
    status,
    startedAtEpochMs,
    lastActiveAtEpochMs,
    activeMinutes,
    ...(intervals.length > 0 ? { intervals } : {}),
    usage: finalUsage,
    rounds: Object.freeze(rounds),
    toolCalls: Object.freeze(allToolCalls),
    sourcePath: filePath,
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
      records,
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
    const records: Readonly<Record<string, unknown>>[] = [
      syntheticMeta,
      ...messagesRaw.map(asRecord).filter((r): r is Readonly<Record<string, unknown>> => r !== undefined),
    ];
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
    status: normalizeSessionStatus(root.status, lastActiveAt, nowEpochMs),
    startedAtEpochMs: startedAt,
    lastActiveAtEpochMs: lastActiveAt,
    activeMinutes,
    usage,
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
    status: normalizeSessionStatus(row.status, lastActiveAt, nowEpochMs),
    startedAtEpochMs: startedAt,
    lastActiveAtEpochMs: lastActiveAt,
    activeMinutes,
    usage,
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

      const sessions: CollectedSession[] = [];
      let scannedFiles = 0;

      for (const filePath of files) {
        const stat = await host.stat(filePath);
        if (!stat || !stat.isFile || stat.sizeBytes === 0) continue;
        if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) continue;
        scannedFiles += 1;
        if (scannedFiles % 16 === 0) await yieldToEventLoop();

        const base = host.basename(filePath).replace(/\.(jsonl|json)$/i, "");
        if (filePath.toLowerCase().endsWith(".jsonl")) {
          const records = await readAllJsonlRecordsIncremental(host, filePath, options.cursorStore);
          const session = buildSessionFromTranscriptRecords(
            spec.catalog.id,
            filePath,
            base,
            records,
            stat.mtimeMs,
            options.nowEpochMs,
            spec.catalog.isContainerAggregator,
          );
          if (session) sessions.push(session);
        } else {
          const text = await host.readText(filePath);
          if (!text) continue;
          const session = buildSessionFromJsonDocument(
            spec.catalog.id,
            filePath,
            base,
            text,
            stat.mtimeMs,
            options.nowEpochMs,
            spec.catalog.isContainerAggregator,
          );
          if (session) sessions.push(session);
        }
      }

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

      for (const dbPath of dbPaths) {
        scannedFiles += 1;
        const result = await readSqliteRowsSafe(host, dbPath, spec.queries);
        if (!result.ok) {
          if (result.unavailable) warning = "node:sqlite unavailable in current runtime";
          continue;
        }
        for (const row of result.rows) {
          const session = buildSessionFromSqliteRow(
            spec.catalog.id,
            dbPath,
            row,
            options.nowEpochMs,
            spec.catalog.isContainerAggregator,
          );
          if (!session) continue;
          if (options.sinceEpochMs !== undefined && session.lastActiveAtEpochMs < options.sinceEpochMs) {
            continue;
          }
          sessions.push(session);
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
