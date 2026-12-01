import type { LocalHostPort } from "../../host/host-port";
import type {
  AgentCollector,
  CollectedSession,
  CollectorScanOptions,
  CollectorScanResult,
  ProviderCatalogEntry,
} from "../collector-types";
import { IncrementalJsonlCursorStore } from "../jsonl-cursor";
import { readSqliteRowsSafe } from "../sqlite-reader";
import {
  asEpochMs,
  asRecord,
  asString,
  buildSessionFromJsonDocument,
  buildSessionFromTranscriptRecords,
  createDirectorySessionCollector,
  createSqliteSessionCollector,
  DEFAULT_SQLITE_SESSION_QUERIES,
  mapWithConcurrency,
  normalizeLocalWorkspacePath,
  parseJsonlText,
  refreshSessionStatusForNow,
  statSqliteFileStamp,
  summarizeToolInput,
} from "./provider-helpers";

export const CN_PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = Object.freeze([
  Object.freeze({
    id: "deepseek-harness",
    slug: "deepseek-harness",
    displayName: "DeepSeek Harness",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/.dsh/sessions",
  }),
  Object.freeze({
    id: "minimax-code",
    slug: "minimax-code",
    displayName: "MiniMax Code",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "$MINIMAX_DATA_DIR (~/.minimax)",
  }),
  Object.freeze({
    id: "qwenwork",
    slug: "qwenwork",
    displayName: "QwenWork",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/.qwenworkcn/projects",
  }),
  Object.freeze({
    id: "qoder",
    slug: "qoder",
    displayName: "Qoder",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/.qoder/projects",
  }),
  Object.freeze({
    id: "workbuddy",
    slug: "workbuddy",
    displayName: "WorkBuddy",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/.workbuddy/projects",
  }),
  Object.freeze({
    id: "kimi-code",
    slug: "kimi-code",
    displayName: "Kimi Code",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/.kimi/sessions",
  }),
  Object.freeze({
    id: "doubao-work",
    slug: "doubao-work",
    displayName: "Doubao Work",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/Library/Application Support/DoubaoWork",
  }),
  Object.freeze({
    id: "teleagent",
    slug: "teleagent",
    displayName: "TeleAgent",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/.local/share/TeleAgent/users/*/teleagent.db",
  }),
  Object.freeze({
    id: "cindy",
    slug: "cindy",
    displayName: "Cindy",
    group: "cn",
    isContainerAggregator: true,
    storageHint: "~/Library/Application Support/{Cindy,CindyGlobal}/cindy-*.db",
  }),
  Object.freeze({
    id: "orca",
    slug: "orca",
    displayName: "Orca",
    group: "oss",
    isContainerAggregator: true,
    storageHint: "~/.orca/",
  }),
  Object.freeze({
    id: "trae",
    slug: "trae",
    displayName: "Trae",
    group: "cn",
    isContainerAggregator: false,
    storageHint: "~/.trae/",
  }),
]);

function normalizeDeepSeekHarnessRecords(
  records: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  const out: Readonly<Record<string, unknown>>[] = [];
  for (const rec of records) {
    const type = asString(rec.type);
    const data = asRecord(rec.data);
    const ts = rec.time ?? rec.createdAt ?? rec.timestamp;
    if (type === "session") {
      out.push(
        Object.freeze({
          ...(rec.id !== undefined ? { sessionId: rec.id } : {}),
          ...(rec.cwd !== undefined ? { cwd: rec.cwd } : {}),
          ...(ts !== undefined ? { timestamp: ts } : {}),
        }),
      );
      continue;
    }
    if (type === "session/title" && data) {
      const title = asString(data.title);
      if (title) out.push(Object.freeze({ title, ...(ts !== undefined ? { timestamp: ts } : {}) }));
      continue;
    }
    if (type === "request/context" && data) {
      const model = asString(data.model);
      if (model) out.push(Object.freeze({ model, ...(ts !== undefined ? { timestamp: ts } : {}) }));
      continue;
    }
    if (type === "user/message" && data) {
      out.push(
        Object.freeze({
          role: "user",
          content: data.content,
          ...(ts !== undefined ? { timestamp: ts } : {}),
        }),
      );
      continue;
    }
    if (type === "assistant/message" && data) {
      out.push(
        Object.freeze({
          role: "assistant",
          ...(data.message !== undefined ? { message: data.message } : {}),
          ...(data.usage !== undefined ? { usage: data.usage } : {}),
          ...(ts !== undefined ? { timestamp: ts } : {}),
        }),
      );
      continue;
    }
    if (type === "tool/call" && data) {
      const toolName = asString(data.name);
      const toolSummary = summarizeToolInput(data.arguments ?? data.input);
      if (toolName) {
        out.push(
          Object.freeze({
            toolName,
            ...(toolSummary ? { toolSummary } : {}),
            ...(ts !== undefined ? { timestamp: ts } : {}),
          }),
        );
      }
      continue;
    }
    if (type === "system/message" || type === "session/title-llm-request") {
      if (ts !== undefined) out.push(Object.freeze({ timestamp: ts }));
      continue;
    }
    out.push(rec);
  }
  return out;
}

export const deepseekHarnessCollector: AgentCollector = Object.freeze({
  catalog: CN_PROVIDER_CATALOG[0]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    return host.pathExists(host.joinPath(host.homedir(), ".dsh", "sessions"));
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const t0 = Date.now();
    const root = host.joinPath(host.homedir(), ".dsh", "sessions");
    if (!(await host.pathExists(root))) {
      return Object.freeze({
        provider: "deepseek-harness",
        installed: false,
        sessions: Object.freeze([]),
        scannedFiles: 0,
        durationMs: Date.now() - t0,
      });
    }

    const legacyDelegate = createDirectorySessionCollector({
      catalog: CN_PROVIDER_CATALOG[0]!,
      resolveRoots: () => [root],
      extensions: [".jsonl", ".json"],
    });
    const legacyRes = await legacyDelegate.scan(host, options);
    const sessions: CollectedSession[] = [...legacyRes.sessions];
    let scannedFiles = legacyRes.scannedFiles;

    if (typeof host.readZstdText === "function") {
      const store = options.cursorStore instanceof IncrementalJsonlCursorStore ? options.cursorStore : undefined;
      const zstdFiles = await host.listFilesRecursive(root, {
        extensions: [".zstd"],
        maxDepth: 5,
        ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
      });
      const zstdResults = await mapWithConcurrency(zstdFiles, 4, async (filePath) => {
        const stat = await host.stat(filePath);
        if (!stat || !stat.isFile || stat.sizeBytes === 0) return undefined;
        if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) return undefined;
        scannedFiles += 1;

        const cached = store?.getSessionEntry(filePath);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.sizeBytes === stat.sizeBytes) {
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

        const decompressed = await host.readZstdText!(filePath);
        if (!decompressed) {
          store?.setSessionEntry(filePath, { mtimeMs: stat.mtimeMs, sizeBytes: stat.sizeBytes });
          return undefined;
        }
        const raw = parseJsonlText(decompressed);
        if (raw.length === 0) {
          store?.setSessionEntry(filePath, { mtimeMs: stat.mtimeMs, sizeBytes: stat.sizeBytes });
          return undefined;
        }
        const normalized = normalizeDeepSeekHarnessRecords(raw);
        const parentDirName = host.basename(host.dirname(filePath));
        const stem = host.basename(filePath).replace(/\.zstd$/i, "");
        const fallbackId =
          parentDirName && parentDirName !== "." && parentDirName.toLowerCase() !== "sessions"
            ? parentDirName
            : stem;
        const session = buildSessionFromTranscriptRecords(
          "deepseek-harness",
          filePath,
          fallbackId,
          normalized,
          stat.mtimeMs,
          options.nowEpochMs,
        );
        store?.setSessionEntry(filePath, {
          mtimeMs: stat.mtimeMs,
          sizeBytes: stat.sizeBytes,
          ...(session ? { session } : {}),
        });
        return session;
      });
      for (const s of zstdResults) {
        if (s) sessions.push(s);
      }
    }

    return Object.freeze({
      provider: "deepseek-harness",
      installed: true,
      sessions: Object.freeze(sessions),
      scannedFiles,
      durationMs: Date.now() - t0,
    });
  },
});

export const minimaxCodeCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[1]!,
  resolveRoots: (host) => {
    const customDir = host.getEnv("MINIMAX_DATA_DIR");
    const base = customDir && customDir.trim().length > 0
      ? customDir.trim()
      : host.joinPath(host.homedir(), ".minimax");
    return [host.joinPath(base, "sessions"), base];
  },
});

export const qwenworkCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[2]!,
  resolveRoots: (host) => [host.joinPath(host.homedir(), ".qwenworkcn", "projects")],
});

export const qoderCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[3]!,
  resolveRoots: (host) => [host.joinPath(host.homedir(), ".qoder", "projects")],
});

export const workbuddyCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[4]!,
  resolveRoots: (host) => [host.joinPath(host.homedir(), ".workbuddy", "projects")],
});

export const kimiCodeCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[5]!,
  resolveRoots: (host) => [host.joinPath(host.homedir(), ".kimi", "sessions")],
});

export const doubaoWorkCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[6]!,
  resolveRoots: (host) => [
    host.joinPath(host.homedir(), "Library", "Application Support", "DoubaoWork"),
    host.joinPath(host.homedir(), ".config", "DoubaoWork"),
  ],
});

export const teleagentCollector: AgentCollector = createSqliteSessionCollector({
  catalog: CN_PROVIDER_CATALOG[7]!,
  resolveDbPaths: async (host: LocalHostPort) => {
    const usersRoot = host.joinPath(host.homedir(), ".local", "share", "TeleAgent", "users");
    if (!(await host.pathExists(usersRoot))) return [];
    const userDirs = await host.readdir(usersRoot);
    const dbs: string[] = [];
    for (const dir of userDirs) {
      if (!dir.isDirectory) continue;
      const candidate = host.joinPath(dir.path, "teleagent.db");
      if (await host.pathExists(candidate)) dbs.push(candidate);
    }
    return dbs;
  },
  queries: DEFAULT_SQLITE_SESSION_QUERIES,
});

export const cindyCollector: AgentCollector = createSqliteSessionCollector({
  catalog: CN_PROVIDER_CATALOG[8]!,
  resolveDbPaths: async (host: LocalHostPort) => {
    const bases = [
      host.joinPath(host.homedir(), "Library", "Application Support", "Cindy"),
      host.joinPath(host.homedir(), "Library", "Application Support", "CindyGlobal"),
    ];
    const dbs: string[] = [];
    for (const base of bases) {
      if (!(await host.pathExists(base))) continue;
      const entries = await host.readdir(base);
      for (const entry of entries) {
        if (entry.isFile && /^cindy-.*\.db$/i.test(entry.name)) {
          dbs.push(entry.path);
        }
      }
    }
    return dbs;
  },
  queries: DEFAULT_SQLITE_SESSION_QUERIES,
});

function orcaDbCandidates(host: LocalHostPort): readonly string[] {
  const home = host.homedir();
  const appData = host.getEnv("APPDATA");
  const candidates = [
    host.joinPath(home, "Library", "Application Support", "orca", "agent-session-domain.db"),
    host.joinPath(home, ".config", "orca", "agent-session-domain.db"),
  ];
  if (appData) {
    candidates.push(host.joinPath(appData, "orca", "agent-session-domain.db"));
  }
  return candidates;
}

export const orcaCollector: AgentCollector = Object.freeze({
  catalog: CN_PROVIDER_CATALOG[9]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    if (await host.pathExists(host.joinPath(host.homedir(), ".orca", "sessions"))) return true;
    for (const dbPath of orcaDbCandidates(host)) {
      if (await host.pathExists(dbPath)) return true;
    }
    return host.pathExists(host.joinPath(host.homedir(), ".orca"));
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const t0 = Date.now();
    const sessionsDir = host.joinPath(host.homedir(), ".orca", "sessions");
    const dbPaths: string[] = [];
    for (const dbPath of orcaDbCandidates(host)) {
      if (await host.pathExists(dbPath)) dbPaths.push(dbPath);
    }
    const hasSessionsDir = await host.pathExists(sessionsDir);
    const hasDotOrca = hasSessionsDir || (await host.pathExists(host.joinPath(host.homedir(), ".orca")));
    if (!hasDotOrca && dbPaths.length === 0) {
      return Object.freeze({
        provider: "orca",
        installed: false,
        sessions: Object.freeze([]),
        scannedFiles: 0,
        durationMs: Date.now() - t0,
      });
    }

    const sessions: CollectedSession[] = [];
    let scannedFiles = 0;

    if (hasSessionsDir) {
      const legacyDelegate = createDirectorySessionCollector({
        catalog: CN_PROVIDER_CATALOG[9]!,
        resolveRoots: () => [sessionsDir],
        extensions: [".jsonl", ".json"],
      });
      const legacyRes = await legacyDelegate.scan(host, options);
      sessions.push(...legacyRes.sessions);
      scannedFiles += legacyRes.scannedFiles;
    }

    const store = options.cursorStore instanceof IncrementalJsonlCursorStore ? options.cursorStore : undefined;
    for (const dbPath of dbPaths) {
      scannedFiles += 1;
      const dbStamp = store ? await statSqliteFileStamp(host, dbPath) : undefined;
      const cached = dbStamp ? store!.getSessionEntry(dbPath) : undefined;
      if (cached && dbStamp && cached.auxStamp === dbStamp.stamp && cached.sessions) {
        for (const s of cached.sessions) {
          const refreshed = refreshSessionStatusForNow(s, options.nowEpochMs);
          if (options.sinceEpochMs !== undefined && refreshed.lastActiveAtEpochMs < options.sinceEpochMs) {
            continue;
          }
          sessions.push(refreshed);
        }
        continue;
      }

      const res = await readSqliteRowsSafe(host, dbPath, [
        { sql: "SELECT session_id, record_json FROM agent_session_records ORDER BY rowid DESC LIMIT 300" },
        { sql: "SELECT session_id, record_json FROM agent_session_records LIMIT 300" },
      ]);
      if (!res.ok) continue;
      const dbSessions: CollectedSession[] = [];
      for (const row of res.rows) {
        const rawJson = asString(row.record_json);
        if (!rawJson) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawJson) as unknown;
        } catch {
          continue;
        }
        const rec = asRecord(parsed);
        if (!rec) continue;
        const sid = asString(rec.sessionId) ?? asString(row.session_id);
        if (!sid) continue;
        const createdAt = asEpochMs(rec.createdAt);
        const updatedAt = asEpochMs(rec.updatedAt) ?? createdAt;
        if (updatedAt === undefined) continue;

        const handleChain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
        let nativeSessionId: string | undefined;
        for (let idx = handleChain.length - 1; idx >= 0; idx -= 1) {
          const entry = asRecord(handleChain[idx]);
          const handleObj = asRecord(entry?.handle);
          const h = asString(handleObj?.nativeId) ?? asString(entry?.handle);
          if (h) {
            nativeSessionId = h;
            break;
          }
        }
        const optionsRec = asRecord(rec.options);
        const model = asString(optionsRec?.model);
        const underlyingProvider = asString(rec.provider);
        const conversationName = asString(rec.conversationName);
        const locRec = asRecord(rec.location);
        const rawWs = asString(locRec?.workspacePath) ?? asString(locRec?.cwd);
        const workspacePath = normalizeLocalWorkspacePath(rawWs);
        const safeStartedAt = createdAt !== undefined && updatedAt - createdAt > 4 * 3_600_000
          ? Math.max(createdAt, updatedAt - 15 * 60_000)
          : (createdAt ?? updatedAt);
        const built = buildSessionFromJsonDocument(
          "orca",
          dbPath,
          sid,
          JSON.stringify({
            sessionId: sid,
            ...(nativeSessionId ? { nativeSessionId } : {}),
            title: conversationName ?? (underlyingProvider ? `Orca (${underlyingProvider}) · ${sid.slice(0, 8)}` : sid),
            ...(workspacePath ? { workspacePath } : {}),
            ...(model ? { model } : {}),
            startedAt: safeStartedAt,
            updatedAt,
          }),
          updatedAt,
          options.nowEpochMs,
          true,
        );
        if (built) dbSessions.push(built);
      }
      if (store && dbStamp) {
        store.setSessionEntry(dbPath, {
          mtimeMs: dbStamp.effectiveMtimeMs,
          sizeBytes: dbStamp.stat.sizeBytes,
          auxStamp: dbStamp.stamp,
          sessions: Object.freeze(dbSessions),
        });
      }
      for (const built of dbSessions) {
        if (options.sinceEpochMs === undefined || built.lastActiveAtEpochMs >= options.sinceEpochMs) {
          sessions.push(built);
        }
      }
    }

    return Object.freeze({
      provider: "orca",
      installed: true,
      sessions: Object.freeze(sessions),
      scannedFiles,
      durationMs: Date.now() - t0,
    });
  },
});

export const traeCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[10]!,
  resolveRoots: (host) => [
    host.joinPath(host.homedir(), ".trae", "sessions"),
    host.joinPath(host.homedir(), ".trae"),
  ],
});

export const CN_AND_EXTRA_COLLECTORS: readonly AgentCollector[] = Object.freeze([
  deepseekHarnessCollector,
  minimaxCodeCollector,
  qwenworkCollector,
  qoderCollector,
  workbuddyCollector,
  kimiCodeCollector,
  doubaoWorkCollector,
  teleagentCollector,
  cindyCollector,
  orcaCollector,
  traeCollector,
]);
