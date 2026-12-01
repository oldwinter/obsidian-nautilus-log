import type { LocalHostPort } from "../../host/host-port";
import type {
  AgentCollector,
  CollectedSession,
  CollectorScanOptions,
  CollectorScanResult,
  ProviderCatalogEntry,
} from "../collector-types";
import { IncrementalJsonlCursorStore } from "../jsonl-cursor";
import {
  asEpochMs,
  asRecord,
  asString,
  buildSessionFromJsonDocument,
  createDirectorySessionCollector,
  mapWithConcurrency,
  normalizeLocalWorkspacePath,
  projectNameFromPath,
  refreshSessionStatusForNow,
  sanitizeSessionTitle,
  scanJsonlSessionIncremental,
  scanJsonSessionCached,
  statSqliteFileStamp,
  summarizeText,
  summarizeToolInput,
} from "./provider-helpers";

export const INTL_PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = Object.freeze([
  Object.freeze({
    id: "claude",
    slug: "claude-code",
    displayName: "Claude Code",
    group: "intl",
    isContainerAggregator: false,
    storageHint: "~/.claude/projects/**/*.jsonl",
  }),
  Object.freeze({
    id: "codex",
    slug: "codex",
    displayName: "Codex",
    group: "intl",
    isContainerAggregator: false,
    storageHint: "~/.codex/sessions/**/*.jsonl",
  }),
  Object.freeze({
    id: "antigravity",
    slug: "antigravity",
    displayName: "Antigravity",
    group: "intl",
    isContainerAggregator: false,
    storageHint: "~/.gemini/{antigravity,antigravity-cli}/brain/*",
  }),
  Object.freeze({
    id: "cursor",
    slug: "cursor",
    displayName: "Cursor",
    group: "intl",
    isContainerAggregator: false,
    storageHint: "~/.cursor/hooks.json + local composer state",
  }),
  Object.freeze({
    id: "gemini-cli",
    slug: "gemini-cli",
    displayName: "Gemini CLI",
    group: "intl",
    isContainerAggregator: false,
    storageHint: "~/.gemini/tmp/*/chats/*.json",
  }),
]);

const CLAUDE_IGNORED_RECORD_TYPES = new Set([
  "api-request-shape",
  "api-request-blob",
  "atis-latch",
  "queue-operation",
  "tools-used",
]);

function normalizeClaudeRecords(
  records: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  const out: Readonly<Record<string, unknown>>[] = [];
  for (const rec of records) {
    if (typeof rec.type === "string" && CLAUDE_IGNORED_RECORD_TYPES.has(rec.type)) {
      continue;
    }
    // Claude Code stores native title in `{ type: "summary", summary: "..." }`
    // and marks subagent logs with `isSidechain: true` + `parentSessionId` / `agentId`
    if (rec.type === "summary" && typeof rec.summary === "string") {
      out.push(Object.freeze({ ...rec, title: rec.summary }));
      continue;
    }
    if (rec.isSidechain === true && typeof rec.sessionId === "string" && typeof rec.agentId === "string") {
      out.push(
        Object.freeze({
          ...rec,
          parentSessionId: rec.sessionId,
          sessionId: `${rec.sessionId}:sub:${rec.agentId}`,
        }),
      );
      continue;
    }
    out.push(rec);
  }
  return out;
}

function normalizeCodexRecords(
  records: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  const out: Readonly<Record<string, unknown>>[] = [];
  for (const rec of records) {
    const payload = asRecord(rec.payload);
    if ((rec.type === "session_meta" || rec.type === "turn_context") && payload) {
      out.push(
        Object.freeze({
          ...payload,
          ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
        }),
      );
      continue;
    }
    if (rec.type === "token_usage_record" && payload) {
      const turnUsage = asRecord(payload.usage) ?? asRecord(payload.turn_token_usage);
      const threadUsage = asRecord(payload.thread_token_usage);
      if (turnUsage) {
        out.push(
          Object.freeze({
            usage: turnUsage,
            ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
          }),
        );
      } else if (threadUsage) {
        out.push(
          Object.freeze({
            cumulativeUsage: threadUsage,
            ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
          }),
        );
      }
      continue;
    }
    if (rec.type === "response_item" && payload) {
      const role = asString(payload.role)?.toLowerCase();
      if (role === "developer" || role === "system") {
        // Keep timestamp only so system prompt boilerplate never becomes firstPrompt/title
        if (rec.timestamp !== undefined) out.push(Object.freeze({ timestamp: rec.timestamp }));
        continue;
      }
      if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const toolName = asString(payload.name) ?? asString(payload.tool_name);
        const rawToolInput = payload.arguments ?? payload.input;
        const toolSummary = summarizeToolInput(rawToolInput);
        out.push(
          Object.freeze({
            ...payload,
            ...(toolName ? { toolName } : {}),
            ...(rawToolInput !== undefined ? { toolInput: rawToolInput } : {}),
            ...(toolSummary ? { toolSummary } : {}),
            ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
          }),
        );
        continue;
      }
      out.push(
        Object.freeze({
          ...payload,
          ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
        }),
      );
      continue;
    }
    if (rec.type === "event_msg" && payload?.type === "token_count") {
      const info = asRecord(payload.info);
      const lastTurnUsage = asRecord(info?.last_token_usage);
      const cumulativeUsage = asRecord(info?.total_token_usage);
      if (lastTurnUsage) {
        out.push(
          Object.freeze({
            usage: lastTurnUsage,
            ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
          }),
        );
      } else if (cumulativeUsage) {
        out.push(
          Object.freeze({
            cumulativeUsage,
            ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
          }),
        );
      } else {
        out.push(
          Object.freeze({
            usage: payload,
            ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
          }),
        );
      }
      continue;
    }
    out.push(rec);
  }
  return out;
}

interface AntigravitySummaryRow {
  readonly title?: string;
  readonly workspacePath?: string;
  readonly status?: string;
  readonly parentSessionId?: string;
}

function parseWorkspaceUrisField(raw: unknown): string | undefined {
  const str = asString(raw);
  if (!str) return undefined;
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const candidate = normalizeLocalWorkspacePath(asString(item));
          if (candidate) return candidate;
        }
      }
    } catch {
      // fall through
    }
  }
  return normalizeLocalWorkspacePath(str);
}

function normalizeAntigravityStatus(raw: unknown): string | undefined {
  const s = asString(raw)?.toUpperCase();
  if (!s) return undefined;
  if (s.includes("RUNNING") || s.includes("ACTIVE") || s.includes("IN_PROGRESS")) return "running";
  if (s.includes("WAITING") || s.includes("APPROVAL") || s.includes("PENDING")) return "waiting";
  if (s.includes("ERROR") || s.includes("FAILED")) return "error";
  if (s.includes("IDLE") || s.includes("COMPLETED") || s.includes("DONE")) return "completed";
  return undefined;
}

async function loadAntigravitySummariesMap(
  host: LocalHostPort,
  baseDirs: readonly string[],
  cursorStore?: CollectorScanOptions["cursorStore"],
): Promise<ReadonlyMap<string, AntigravitySummaryRow>> {
  const store = cursorStore instanceof IncrementalJsonlCursorStore ? cursorStore : undefined;
  const map = new Map<string, AntigravitySummaryRow>();
  for (const baseDir of baseDirs) {
    const dbPath = host.joinPath(baseDir, "conversation_summaries.db");
    const dbStamp = await statSqliteFileStamp(host, dbPath);
    if (!dbStamp) continue;

    const cacheKey = `ag-summaries:${dbPath}`;
    let rowsMap = store?.getAuxCache<ReadonlyMap<string, AntigravitySummaryRow>>(cacheKey, dbStamp.stamp);
    if (!rowsMap) {
      const res = await host.querySqliteReadOnly(
        dbPath,
        "SELECT conversation_id, title, workspace_uris, status, parent_conversation_id FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 1200",
      );
      if (!res.ok) continue;
      const fresh = new Map<string, AntigravitySummaryRow>();
      for (const row of res.rows) {
        const id = asString(row.conversation_id);
        if (!id || fresh.has(id)) continue;
        const rawTitle = asString(row.title);
        const title = rawTitle ? sanitizeSessionTitle(rawTitle) : undefined;
        const workspacePath = parseWorkspaceUrisField(row.workspace_uris);
        const status = normalizeAntigravityStatus(row.status);
        const parentSessionId = asString(row.parent_conversation_id);
        fresh.set(
          id,
          Object.freeze({
            ...(title ? { title: summarizeText(title, 64) } : {}),
            ...(workspacePath ? { workspacePath } : {}),
            ...(status ? { status } : {}),
            ...(parentSessionId ? { parentSessionId } : {}),
          }),
        );
      }
      rowsMap = fresh;
      store?.setAuxCache(cacheKey, dbStamp.stamp, rowsMap, dbStamp.effectiveMtimeMs);
    }

    for (const [id, entry] of rowsMap) {
      if (!map.has(id)) map.set(id, entry);
    }
  }
  return map;
}

function normalizeAntigravityRecords(
  records: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  const out: Readonly<Record<string, unknown>>[] = [];
  for (const rec of records) {
    const type = asString(rec.type)?.toUpperCase();
    const ts = rec.created_at ?? rec.timestamp;
    if (type === "USER_INPUT") {
      out.push(
        Object.freeze({
          ...rec,
          role: "user",
          ...(ts !== undefined ? { timestamp: ts } : {}),
        }),
      );
      continue;
    }
    if (type === "PLANNER_RESPONSE") {
      const hasUsage =
        rec.input_tokens !== undefined
        || rec.output_tokens !== undefined
        || rec.cache_read_tokens !== undefined;
      const usageObj = hasUsage
        ? Object.freeze({
            ...(rec.input_tokens !== undefined ? { input_tokens: rec.input_tokens } : {}),
            ...(rec.output_tokens !== undefined ? { output_tokens: rec.output_tokens } : {}),
            ...(rec.cache_read_tokens !== undefined ? { cache_read_tokens: rec.cache_read_tokens } : {}),
          })
        : undefined;
      // Never promote raw internal `thinking` / reasoning blocks into user-facing conclusions.
      const visibleContent =
        asString(rec.content)
        ?? asString(rec.response)
        ?? asString(rec.text)
        ?? asString(rec.output);
      if (visibleContent) {
        out.push(
          Object.freeze({
            ...rec,
            role: "assistant",
            content: visibleContent,
            ...(ts !== undefined ? { timestamp: ts } : {}),
            ...(usageObj ? { usage: usageObj } : {}),
          }),
        );
      } else {
        // Keep timestamp, model, tool calls, and token usage without emitting a fake thought round.
        out.push(
          Object.freeze({
            ...(ts !== undefined ? { timestamp: ts } : {}),
            ...(rec.model !== undefined ? { model: rec.model } : {}),
            ...(rec.tool_calls !== undefined ? { tool_calls: rec.tool_calls } : {}),
            ...(usageObj ? { usage: usageObj } : {}),
          }),
        );
      }
      continue;
    }
    if (type === "SYSTEM_MESSAGE" || type === "GENERIC") {
      // Preserve timestamp for active interval clustering without polluting firstPrompt/title
      if (ts !== undefined) out.push(Object.freeze({ timestamp: ts }));
      continue;
    }
    out.push(rec);
  }
  return out;
}

async function listCodexJsonlFilesPruned(
  host: LocalHostPort,
  root: string,
  sinceEpochMs: number | undefined,
  maxFiles = 2_000,
): Promise<readonly string[]> {
  if (sinceEpochMs === undefined) {
    return host.listFilesRecursive(root, { extensions: [".jsonl"], maxDepth: 6, maxFiles });
  }
  // Generous 2-day buffer handles UTC-12..UTC+14 timezone boundaries cleanly
  const cutoffMs = sinceEpochMs - 2 * 86_400_000;
  const collected: string[] = [];

  const collectRecursive = async (dirPath: string, depth: number): Promise<void> => {
    if (depth > 6 || collected.length >= maxFiles) return;
    const found = await host.listFilesRecursive(dirPath, {
      extensions: [".jsonl"],
      maxDepth: Math.max(0, 6 - depth),
      maxFiles: Math.max(1, maxFiles - collected.length),
    });
    for (const f of found) {
      if (collected.length >= maxFiles) break;
      collected.push(f);
    }
  };

  const yearEntries = await host.readdir(root);
  for (const yEntry of yearEntries) {
    if (collected.length >= maxFiles) break;
    if (yEntry.isFile) {
      if (yEntry.name.toLowerCase().endsWith(".jsonl")) collected.push(yEntry.path);
      continue;
    }
    if (!yEntry.isDirectory) continue;
    if (!/^\d{4}$/.test(yEntry.name)) {
      await collectRecursive(yEntry.path, 1);
      continue;
    }
    const year = Number.parseInt(yEntry.name, 10);
    if (Date.UTC(year + 1, 0, 1) < cutoffMs) continue;

    const monthEntries = await host.readdir(yEntry.path);
    for (const mEntry of monthEntries) {
      if (collected.length >= maxFiles) break;
      if (mEntry.isFile) {
        if (mEntry.name.toLowerCase().endsWith(".jsonl")) collected.push(mEntry.path);
        continue;
      }
      if (!mEntry.isDirectory) continue;
      if (!/^\d{2}$/.test(mEntry.name)) {
        await collectRecursive(mEntry.path, 2);
        continue;
      }
      const month = Number.parseInt(mEntry.name, 10);
      if (month < 1 || month > 12) {
        await collectRecursive(mEntry.path, 2);
        continue;
      }
      if (Date.UTC(year, month, 1) < cutoffMs) continue;

      const dayEntries = await host.readdir(mEntry.path);
      for (const dEntry of dayEntries) {
        if (collected.length >= maxFiles) break;
        if (dEntry.isFile) {
          if (dEntry.name.toLowerCase().endsWith(".jsonl")) collected.push(dEntry.path);
          continue;
        }
        if (!dEntry.isDirectory) continue;
        if (!/^\d{2}$/.test(dEntry.name)) {
          await collectRecursive(dEntry.path, 3);
          continue;
        }
        const day = Number.parseInt(dEntry.name, 10);
        if (day < 1 || day > 31) {
          await collectRecursive(dEntry.path, 3);
          continue;
        }
        if (Date.UTC(year, month - 1, day + 1) < cutoffMs) continue;
        await collectRecursive(dEntry.path, 3);
      }
    }
  }
  return collected;
}

/**
 * 1. Claude Code collector (`~/.claude/projects/**\/*.jsonl`)
 */
export const claudeCollector: AgentCollector = Object.freeze({
  catalog: INTL_PROVIDER_CATALOG[0]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    return host.pathExists(host.joinPath(host.homedir(), ".claude", "projects"));
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const t0 = Date.now();
    const root = host.joinPath(host.homedir(), ".claude", "projects");
    if (!(await host.pathExists(root))) {
      return Object.freeze({
        provider: "claude",
        installed: false,
        sessions: Object.freeze([]),
        scannedFiles: 0,
        durationMs: Date.now() - t0,
      });
    }
    const files = await host.listFilesRecursive(root, {
      extensions: [".jsonl"],
      maxDepth: 5,
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    });

    let scannedFiles = 0;
    const results = await mapWithConcurrency(files, 8, async (filePath) => {
      const stat = await host.stat(filePath);
      if (!stat || !stat.isFile || stat.sizeBytes === 0) return undefined;
      if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) return undefined;
      scannedFiles += 1;
      const fallbackId = host.basename(filePath).replace(/\.jsonl$/i, "");
      return scanJsonlSessionIncremental(host, filePath, stat, options, {
        provider: "claude",
        fallbackSessionId: fallbackId,
        normalizeRecords: normalizeClaudeRecords,
      });
    });
    const sessions = results.filter((s): s is CollectedSession => s !== undefined);

    return Object.freeze({
      provider: "claude",
      installed: true,
      sessions: Object.freeze(sessions),
      scannedFiles,
      durationMs: Date.now() - t0,
    });
  },
});

/**
 * 2. Codex collector (`~/.codex/sessions/**\/*.jsonl`)
 */
export const codexCollector: AgentCollector = Object.freeze({
  catalog: INTL_PROVIDER_CATALOG[1]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    return host.pathExists(host.joinPath(host.homedir(), ".codex", "sessions"));
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const t0 = Date.now();
    const root = host.joinPath(host.homedir(), ".codex", "sessions");
    if (!(await host.pathExists(root))) {
      return Object.freeze({
        provider: "codex",
        installed: false,
        sessions: Object.freeze([]),
        scannedFiles: 0,
        durationMs: Date.now() - t0,
      });
    }
    const files = await listCodexJsonlFilesPruned(host, root, options.sinceEpochMs, options.maxFiles);

    let scannedFiles = 0;
    const results = await mapWithConcurrency(files, 8, async (filePath) => {
      const stat = await host.stat(filePath);
      if (!stat || !stat.isFile || stat.sizeBytes === 0) return undefined;
      if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) return undefined;
      scannedFiles += 1;
      const fallbackId = host.basename(filePath).replace(/\.jsonl$/i, "");
      return scanJsonlSessionIncremental(host, filePath, stat, options, {
        provider: "codex",
        fallbackSessionId: fallbackId,
        normalizeRecords: normalizeCodexRecords,
      });
    });
    const sessions = results.filter((s): s is CollectedSession => s !== undefined);

    return Object.freeze({
      provider: "codex",
      installed: true,
      sessions: Object.freeze(sessions),
      scannedFiles,
      durationMs: Date.now() - t0,
    });
  },
});

/**
 * 3. Antigravity collector (`~/.gemini/antigravity/brain/*` & `~/.gemini/antigravity-cli/brain/*`)
 */
export const antigravityCollector: AgentCollector = Object.freeze({
  catalog: INTL_PROVIDER_CATALOG[2]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    return (
      (await host.pathExists(host.joinPath(host.homedir(), ".gemini", "antigravity", "brain")))
      || (await host.pathExists(host.joinPath(host.homedir(), ".gemini", "antigravity-cli", "brain")))
    );
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const t0 = Date.now();
    const baseDirs = [
      host.joinPath(host.homedir(), ".gemini", "antigravity"),
      host.joinPath(host.homedir(), ".gemini", "antigravity-cli"),
    ];
    const roots: string[] = [];
    const existingBases: string[] = [];
    for (const base of baseDirs) {
      const brain = host.joinPath(base, "brain");
      if (await host.pathExists(brain)) {
        roots.push(brain);
        existingBases.push(base);
      }
    }
    if (roots.length === 0) {
      return Object.freeze({
        provider: "antigravity",
        installed: false,
        sessions: Object.freeze([]),
        scannedFiles: 0,
        durationMs: Date.now() - t0,
      });
    }

    const summariesMap = await loadAntigravitySummariesMap(host, existingBases, options.cursorStore);
    const allDirs: Array<{ readonly convId: string; readonly path: string }> = [];
    for (const root of roots) {
      const convDirs = await host.readdir(root);
      for (const dir of convDirs) {
        if (dir.isDirectory) allDirs.push({ convId: dir.name, path: dir.path });
      }
    }

    let scannedFiles = 0;
    const results = await mapWithConcurrency(allDirs, 8, async (dir) => {
      const convId = dir.convId;
      const transcriptPath = host.joinPath(dir.path, ".system_generated", "logs", "transcript.jsonl");
      const taskPath = host.joinPath(dir.path, "task.md");
      const metaPath = host.joinPath(dir.path, "metadata.json");
      const summaryMeta = summariesMap.get(convId);
      const metaStamp = `${summaryMeta?.title ?? ""}|${summaryMeta?.workspacePath ?? ""}|${summaryMeta?.parentSessionId ?? ""}|${summaryMeta?.status ?? ""}`;

      const tStat = await host.stat(transcriptPath);
      if (tStat?.isFile) {
        if (options.sinceEpochMs !== undefined && tStat.mtimeMs < options.sinceEpochMs) return undefined;
        scannedFiles += 1;

        return scanJsonlSessionIncremental(host, transcriptPath, tStat, options, {
          provider: "antigravity",
          fallbackSessionId: convId,
          normalizeRecords: normalizeAntigravityRecords,
          auxStamp: metaStamp,
          resolveOverrides: async () => {
            let explicitTitle = summaryMeta?.title;
            if (!explicitTitle && (await host.pathExists(taskPath))) {
              const taskMd = await host.readText(taskPath);
              const heading = taskMd?.match(/^#[ \t]+(.+)$/m)?.[1];
              const cleanHeading = heading ? sanitizeSessionTitle(heading) : "";
              if (cleanHeading) explicitTitle = summarizeText(cleanHeading, 64);
            }
            return {
              ...(explicitTitle ? { title: explicitTitle } : {}),
              ...(summaryMeta?.workspacePath ? { workspacePath: summaryMeta.workspacePath } : {}),
              ...(summaryMeta?.parentSessionId ? { parentSessionId: summaryMeta.parentSessionId } : {}),
              ...(summaryMeta?.status !== undefined ? { defaultRawStatus: summaryMeta.status } : {}),
            };
          },
        });
      }

      const mStat = await host.stat(metaPath);
      if (mStat?.isFile) {
        if (options.sinceEpochMs !== undefined && mStat.mtimeMs < options.sinceEpochMs) return undefined;
        scannedFiles += 1;

        return scanJsonSessionCached(host, metaPath, mStat, options, {
          provider: "antigravity",
          fallbackSessionId: convId,
          auxStamp: metaStamp,
          postProcess: async (session) => {
            let explicitTitle = summaryMeta?.title;
            if (!explicitTitle && session.title === convId && (await host.pathExists(taskPath))) {
              const taskMd = await host.readText(taskPath);
              const heading = taskMd?.match(/^#[ \t]+(.+)$/m)?.[1];
              const cleanHeading = heading ? sanitizeSessionTitle(heading) : "";
              if (cleanHeading) explicitTitle = summarizeText(cleanHeading, 64);
            }
            if (!explicitTitle && !(summaryMeta?.workspacePath && !session.workspacePath)) {
              return session;
            }
            return Object.freeze({
              ...session,
              ...(explicitTitle && session.title === convId ? { title: explicitTitle } : {}),
              ...(summaryMeta?.workspacePath && !session.workspacePath
                ? {
                    workspacePath: summaryMeta.workspacePath,
                    ...(projectNameFromPath(summaryMeta.workspacePath)
                      ? { projectName: projectNameFromPath(summaryMeta.workspacePath)! }
                      : {}),
                  }
                : {}),
            });
          },
        });
      }
      return undefined;
    });

    const sessions = results.filter((s): s is CollectedSession => s !== undefined);

    return Object.freeze({
      provider: "antigravity",
      installed: true,
      sessions: Object.freeze(sessions),
      scannedFiles,
      durationMs: Date.now() - t0,
    });
  },
});

function cursorStateDbCandidates(host: LocalHostPort): readonly string[] {
  const home = host.homedir();
  const appData = host.getEnv("APPDATA");
  const candidates = [
    host.joinPath(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"),
    host.joinPath(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
  ];
  if (appData) {
    candidates.push(host.joinPath(appData, "Cursor", "User", "globalStorage", "state.vscdb"));
  }
  return candidates;
}

async function scanCursorSqliteVscdb(
  host: LocalHostPort,
  options: CollectorScanOptions,
): Promise<Readonly<{ readonly foundDb: boolean; readonly sessions: readonly CollectedSession[] }>> {
  let foundDb = false;
  const sessions: CollectedSession[] = [];
  const store = options.cursorStore instanceof IncrementalJsonlCursorStore ? options.cursorStore : undefined;

  for (const dbPath of cursorStateDbCandidates(host)) {
    const dbStamp = await statSqliteFileStamp(host, dbPath);
    if (!dbStamp) continue;
    const stat = dbStamp.stat;
    foundDb = true;
    if (options.sinceEpochMs !== undefined && dbStamp.effectiveMtimeMs < options.sinceEpochMs) continue;

    const cached = store?.getSessionEntry(dbPath);
    if (cached && cached.auxStamp === dbStamp.stamp && cached.sessions) {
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

    const queryOrderedOrFallback = async (
      orderedSql: string,
      fallbackSql: string,
    ) => {
      const ordered = await host.querySqliteReadOnly(dbPath, orderedSql);
      return ordered.ok ? ordered : host.querySqliteReadOnly(dbPath, fallbackSql);
    };
    const queryRes = await queryOrderedOrFallback(
      "SELECT key, value FROM ItemTable WHERE key IN ('composer.composerData', 'aiService.prompts', 'aiService.generations') OR key LIKE 'composerData:%' ORDER BY rowid DESC LIMIT 100",
      "SELECT key, value FROM ItemTable WHERE key IN ('composer.composerData', 'aiService.prompts', 'aiService.generations') OR key LIKE 'composerData:%' LIMIT 100",
    );
    const diskKvRes = await queryOrderedOrFallback(
      "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' ORDER BY rowid DESC LIMIT 100",
      "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT 100",
    );
    const seenKeys = new Set<string>();
    const allRows: Array<Readonly<Record<string, unknown>>> = [];
    for (const row of [
      ...(queryRes.ok ? queryRes.rows : []),
      ...(diskKvRes.ok ? diskKvRes.rows : []),
    ]) {
      const key = asString(row.key);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      allRows.push(row);
    }
    if (allRows.length === 0) continue;

    const dbSessions: CollectedSession[] = [];
    const dbRawStatuses: Array<Readonly<{ readonly rawStatus?: unknown }>> = [];
    const seenSessionIds = new Set<string>();
    for (const row of allRows) {
      const key = asString(row.key);
      const rawValue = typeof row.value === "string" ? row.value : undefined;
      if (!key || !rawValue) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawValue) as unknown;
      } catch {
        continue;
      }
      const buildCursorComposer = (
        item: Readonly<Record<string, unknown>>,
        fallbackId: string,
      ): { readonly session: CollectedSession; readonly rawStatus?: unknown } | undefined => {
        const id = asString(item.composerId) ?? asString(item.id) ?? fallbackId;
        if (seenSessionIds.has(id)) return undefined;
        const createdMs = asEpochMs(item.createdAt) ?? stat.mtimeMs;
        const updatedMs = asEpochMs(item.lastUpdatedAt ?? item.updatedAt ?? item.lastActiveAt) ?? createdMs;
        const safeStartedMs =
          updatedMs - createdMs > 4 * 3_600_000 ? Math.max(createdMs, updatedMs - 15 * 60_000) : createdMs;
        const workspacePath = normalizeLocalWorkspacePath(
          asString(item.workspacePath) ?? asString(item.workspaceUri),
        );
        const built = buildSessionFromJsonDocument(
          "cursor",
          dbPath,
          id,
          JSON.stringify({
            sessionId: id,
            title: asString(item.name) ?? asString(item.subtitle) ?? id,
            createdAt: safeStartedMs,
            updatedAt: updatedMs,
            status: item.status,
            ...(workspacePath ? { workspacePath } : {}),
          }),
          updatedMs,
          options.nowEpochMs,
        );
        if (built) {
          seenSessionIds.add(built.sessionId);
          return { session: built, rawStatus: item.status };
        }
        return undefined;
      };

      if (key === "composer.composerData") {
        const rec = asRecord(parsed);
        const allComposers = Array.isArray(rec?.allComposers) ? rec.allComposers : [];
        for (let idx = 0; idx < allComposers.length; idx += 1) {
          const item = asRecord(allComposers[idx]);
          if (!item) continue;
          const built = buildCursorComposer(item, `cursor-composer-${idx + 1}`);
          if (built) {
            dbSessions.push(built.session);
            dbRawStatuses.push(Object.freeze({ rawStatus: built.rawStatus }));
          }
        }
      } else if (key.startsWith("composerData:")) {
        const fallbackId = key.slice("composerData:".length) || "cursor-composer";
        const item = asRecord(parsed);
        if (item) {
          const built = buildCursorComposer(item, fallbackId);
          if (built) {
            dbSessions.push(built.session);
            dbRawStatuses.push(Object.freeze({ rawStatus: built.rawStatus }));
          }
        }
      } else if (key === "aiService.prompts" && Array.isArray(parsed) && parsed.length > 0) {
        if (seenSessionIds.has("cursor-prompts")) continue;
        const lastEntry = asRecord(parsed[parsed.length - 1]);
        const promptText = asString(lastEntry?.text) ?? asString(lastEntry?.prompt);
        if (promptText) {
          const built = buildSessionFromJsonDocument(
            "cursor",
            dbPath,
            "cursor-prompts",
            JSON.stringify({
              sessionId: "cursor-prompts",
              title: summarizeText(promptText, 56),
              prompt: promptText,
              updatedAt: stat.mtimeMs,
            }),
            stat.mtimeMs,
            options.nowEpochMs,
          );
          if (built) {
            seenSessionIds.add("cursor-prompts");
            dbSessions.push(built);
            dbRawStatuses.push(Object.freeze({}));
          }
        }
      }
    }

    store?.setSessionEntry(dbPath, {
      mtimeMs: dbStamp.effectiveMtimeMs,
      sizeBytes: stat.sizeBytes,
      auxStamp: dbStamp.stamp,
      sessions: Object.freeze(dbSessions),
      sessionRawStatuses: Object.freeze(dbRawStatuses),
    });

    for (const s of dbSessions) {
      if (options.sinceEpochMs === undefined || s.lastActiveAtEpochMs >= options.sinceEpochMs) {
        sessions.push(s);
      }
    }
  }

  return Object.freeze({ foundDb, sessions: Object.freeze(sessions) });
}

/**
 * 4. Cursor collector (`~/.cursor/hooks.json`, local workspace/composer state, and `state.vscdb` SQLite)
 */
export const cursorCollector: AgentCollector = Object.freeze({
  catalog: INTL_PROVIDER_CATALOG[3]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    const base = host.joinPath(host.homedir(), ".cursor");
    if (
      (await host.pathExists(host.joinPath(base, "hooks.json")))
      || (await host.pathExists(host.joinPath(base, "projects")))
      || (await host.pathExists(host.joinPath(base, "sessions")))
    ) {
      return true;
    }
    for (const dbPath of cursorStateDbCandidates(host)) {
      if (await host.pathExists(dbPath)) return true;
    }
    return false;
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const delegate = createDirectorySessionCollector({
      catalog: INTL_PROVIDER_CATALOG[3]!,
      resolveRoots: (h) => [
        h.joinPath(h.homedir(), ".cursor", "sessions"),
        h.joinPath(h.homedir(), ".cursor", "projects"),
        h.joinPath(h.homedir(), ".cursor", "composer"),
      ],
      extensions: [".jsonl", ".json"],
      fileFilter: (filePath) => {
        const norm = filePath.replaceAll("\\", "/");
        if (
          norm.includes("/canvases/")
          || norm.includes("/terminals/")
          || norm.includes("/mcps/")
          || norm.includes("/plugins/")
          || norm.includes("/extensions/")
          || norm.includes("/skills-cursor/")
        ) {
          return false;
        }
        const base = norm.split("/").pop() ?? "";
        return !base.startsWith(".agent-data-cleanup-");
      },
    });
    const [res, sqliteRes] = await Promise.all([
      delegate.scan(host, options),
      scanCursorSqliteVscdb(host, options),
    ]);
    const hasHooks = await host.pathExists(host.joinPath(host.homedir(), ".cursor", "hooks.json"));
    const installed = res.installed || sqliteRes.foundDb || hasHooks;
    const mergedSessions = [...res.sessions, ...sqliteRes.sessions];
    return Object.freeze({
      ...res,
      installed,
      sessions: Object.freeze(mergedSessions),
      scannedFiles: res.scannedFiles + (sqliteRes.foundDb ? 1 : 0),
    });
  },
});

/**
 * 5. Gemini CLI collector (`~/.gemini/tmp/*\/chats/*.json`)
 */
export const geminiCliCollector: AgentCollector = Object.freeze({
  catalog: INTL_PROVIDER_CATALOG[4]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    return host.pathExists(host.joinPath(host.homedir(), ".gemini", "tmp"));
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const t0 = Date.now();
    const tmpRoot = host.joinPath(host.homedir(), ".gemini", "tmp");
    if (!(await host.pathExists(tmpRoot))) {
      return Object.freeze({
        provider: "gemini-cli",
        installed: false,
        sessions: Object.freeze([]),
        scannedFiles: 0,
        durationMs: Date.now() - t0,
      });
    }
    const files = await host.listFilesRecursive(tmpRoot, {
      extensions: [".json"],
      maxDepth: 4,
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    });
    const chatFiles = files.filter((filePath) => filePath.replaceAll("\\", "/").includes("/chats/"));
    let scannedFiles = 0;

    const results = await mapWithConcurrency(chatFiles, 8, async (filePath) => {
      const stat = await host.stat(filePath);
      if (!stat || !stat.isFile) return undefined;
      if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) return undefined;
      scannedFiles += 1;
      const fallbackId = host.basename(filePath).replace(/\.json$/i, "");
      return scanJsonSessionCached(host, filePath, stat, options, {
        provider: "gemini-cli",
        fallbackSessionId: fallbackId,
      });
    });
    const sessions = results.filter((s): s is CollectedSession => s !== undefined);

    return Object.freeze({
      provider: "gemini-cli",
      installed: true,
      sessions: Object.freeze(sessions),
      scannedFiles,
      durationMs: Date.now() - t0,
    });
  },
});

export const INTL_COLLECTORS: readonly AgentCollector[] = Object.freeze([
  claudeCollector,
  codexCollector,
  antigravityCollector,
  cursorCollector,
  geminiCliCollector,
]);

export function intlProviderAlias(raw: string): string | undefined {
  const lower = raw.trim().toLowerCase();
  const entry = INTL_PROVIDER_CATALOG.find((c) => c.id === lower || c.slug === lower);
  return asString(entry?.id);
}
