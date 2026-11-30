import type { LocalHostPort } from "../../host/host-port";
import type {
  AgentCollector,
  CollectedSession,
  CollectorScanOptions,
  CollectorScanResult,
  ProviderCatalogEntry,
} from "../collector-types";
import { readAllJsonlRecordsIncremental } from "../jsonl-cursor";
import {
  asRecord,
  asString,
  buildSessionFromJsonDocument,
  buildSessionFromTranscriptRecords,
  createDirectorySessionCollector,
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
    storageHint: "~/.gemini/antigravity/brain/*",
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

function normalizeClaudeRecords(
  records: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  return records.map((rec) => {
    // Claude Code stores native title in `{ type: "summary", summary: "..." }`
    // and marks subagent logs with `isSidechain: true` + `parentSessionId` / `agentId`
    if (rec.type === "summary" && typeof rec.summary === "string") {
      return Object.freeze({ ...rec, title: rec.summary });
    }
    if (rec.isSidechain === true && typeof rec.sessionId === "string" && typeof rec.agentId === "string") {
      return Object.freeze({
        ...rec,
        parentSessionId: rec.sessionId,
        sessionId: `${rec.sessionId}:sub:${rec.agentId}`,
      });
    }
    return rec;
  });
}

function normalizeCodexRecords(
  records: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  const out: Readonly<Record<string, unknown>>[] = [];
  for (const rec of records) {
    const payload = asRecord(rec.payload);
    if (rec.type === "session_meta" && payload) {
      out.push(
        Object.freeze({
          ...payload,
          ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
        }),
      );
      continue;
    }
    if (rec.type === "response_item" && payload) {
      if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const toolName = asString(payload.name) ?? asString(payload.tool_name);
        const toolSummary = summarizeToolInput(payload.arguments ?? payload.input);
        out.push(
          Object.freeze({
            ...payload,
            ...(toolName ? { toolName } : {}),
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
    const sessions: CollectedSession[] = [];
    let scannedFiles = 0;

    for (const filePath of files) {
      const stat = await host.stat(filePath);
      if (!stat || !stat.isFile) continue;
      if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) continue;
      scannedFiles += 1;
      const raw = await readAllJsonlRecordsIncremental(host, filePath, options.cursorStore);
      const normalized = normalizeClaudeRecords(raw);
      const fallbackId = host.basename(filePath).replace(/\.jsonl$/i, "");
      const session = buildSessionFromTranscriptRecords(
        "claude",
        filePath,
        fallbackId,
        normalized,
        stat.mtimeMs,
        options.nowEpochMs,
      );
      if (session) sessions.push(session);
    }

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
    const files = await host.listFilesRecursive(root, {
      extensions: [".jsonl"],
      maxDepth: 6,
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    });
    const sessions: CollectedSession[] = [];
    let scannedFiles = 0;

    for (const filePath of files) {
      const stat = await host.stat(filePath);
      if (!stat || !stat.isFile) continue;
      if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) continue;
      scannedFiles += 1;
      const raw = await readAllJsonlRecordsIncremental(host, filePath, options.cursorStore);
      const normalized = normalizeCodexRecords(raw);
      const fallbackId = host.basename(filePath).replace(/\.jsonl$/i, "");
      const session = buildSessionFromTranscriptRecords(
        "codex",
        filePath,
        fallbackId,
        normalized,
        stat.mtimeMs,
        options.nowEpochMs,
      );
      if (session) sessions.push(session);
    }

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
    const candidates = [
      host.joinPath(host.homedir(), ".gemini", "antigravity", "brain"),
      host.joinPath(host.homedir(), ".gemini", "antigravity-cli", "brain"),
    ];
    const roots: string[] = [];
    for (const c of candidates) {
      if (await host.pathExists(c)) roots.push(c);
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

    const sessions: CollectedSession[] = [];
    let scannedFiles = 0;

    for (const root of roots) {
      const convDirs = await host.readdir(root);
      for (const dir of convDirs) {
        if (!dir.isDirectory) continue;
        const convId = dir.name;
        const transcriptPath = host.joinPath(dir.path, ".system_generated", "logs", "transcript.jsonl");
        const taskPath = host.joinPath(dir.path, "task.md");
        const metaPath = host.joinPath(dir.path, "metadata.json");

        let explicitTitle: string | undefined;
        if (await host.pathExists(taskPath)) {
          const taskMd = await host.readText(taskPath);
          const heading = taskMd?.match(/^#[ \t]+(.+)$/m)?.[1];
          if (heading) explicitTitle = summarizeText(heading, 64);
        }

        const tStat = await host.stat(transcriptPath);
        if (tStat?.isFile) {
          if (options.sinceEpochMs !== undefined && tStat.mtimeMs < options.sinceEpochMs) continue;
          scannedFiles += 1;
          const raw = await readAllJsonlRecordsIncremental(host, transcriptPath, options.cursorStore);
          const withMeta = explicitTitle
            ? [Object.freeze({ sessionId: convId, title: explicitTitle }), ...raw]
            : [Object.freeze({ sessionId: convId }), ...raw];
          const session = buildSessionFromTranscriptRecords(
            "antigravity",
            transcriptPath,
            convId,
            withMeta,
            tStat.mtimeMs,
            options.nowEpochMs,
          );
          if (session) sessions.push(session);
          continue;
        }

        const mStat = await host.stat(metaPath);
        if (mStat?.isFile) {
          if (options.sinceEpochMs !== undefined && mStat.mtimeMs < options.sinceEpochMs) continue;
          scannedFiles += 1;
          const text = await host.readText(metaPath);
          if (!text) continue;
          const session = buildSessionFromJsonDocument(
            "antigravity",
            metaPath,
            convId,
            text,
            mStat.mtimeMs,
            options.nowEpochMs,
          );
          if (session) {
            sessions.push(
              explicitTitle && session.title === convId
                ? Object.freeze({ ...session, title: explicitTitle })
                : session,
            );
          }
        }
      }
    }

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

  for (const dbPath of cursorStateDbCandidates(host)) {
    const stat = await host.stat(dbPath);
    if (!stat?.isFile) continue;
    foundDb = true;
    if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) continue;

    const queryRes = await host.querySqliteReadOnly(
      dbPath,
      "SELECT key, value FROM ItemTable WHERE key IN ('composer.composerData', 'aiService.prompts', 'aiService.generations') OR key LIKE 'composerData:%' LIMIT 100",
    );
    if (!queryRes.ok) continue;

    for (const row of queryRes.rows) {
      const key = asString(row.key);
      const rawValue = typeof row.value === "string" ? row.value : undefined;
      if (!key || !rawValue) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawValue) as unknown;
      } catch {
        continue;
      }
      if (key === "composer.composerData") {
        const rec = asRecord(parsed);
        const allComposers = Array.isArray(rec?.allComposers) ? rec.allComposers : [];
        for (let idx = 0; idx < allComposers.length; idx += 1) {
          const item = asRecord(allComposers[idx]);
          if (!item) continue;
          const id = asString(item.composerId) ?? asString(item.id) ?? `cursor-composer-${idx + 1}`;
          const built = buildSessionFromJsonDocument(
            "cursor",
            dbPath,
            id,
            JSON.stringify({
              sessionId: id,
              title: asString(item.name) ?? asString(item.subtitle) ?? id,
              createdAt: item.createdAt ?? stat.mtimeMs,
              updatedAt: item.lastUpdatedAt ?? item.updatedAt ?? stat.mtimeMs,
              status: item.status,
              workspacePath: asString(item.workspacePath),
            }),
            stat.mtimeMs,
            options.nowEpochMs,
          );
          if (built && (options.sinceEpochMs === undefined || built.lastActiveAtEpochMs >= options.sinceEpochMs)) {
            sessions.push(built);
          }
        }
      } else if (key.startsWith("composerData:")) {
        const fallbackId = key.slice("composerData:".length) || "cursor-composer";
        const built = buildSessionFromJsonDocument(
          "cursor",
          dbPath,
          fallbackId,
          rawValue,
          stat.mtimeMs,
          options.nowEpochMs,
        );
        if (built && (options.sinceEpochMs === undefined || built.lastActiveAtEpochMs >= options.sinceEpochMs)) {
          sessions.push(built);
        }
      } else if (key === "aiService.prompts" && Array.isArray(parsed) && parsed.length > 0) {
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
          if (built) sessions.push(built);
        }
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
    const sessions: CollectedSession[] = [];
    let scannedFiles = 0;

    for (const filePath of chatFiles) {
      const stat = await host.stat(filePath);
      if (!stat || !stat.isFile) continue;
      if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) continue;
      scannedFiles += 1;
      const text = await host.readText(filePath);
      if (!text) continue;
      const fallbackId = host.basename(filePath).replace(/\.json$/i, "");
      const session = buildSessionFromJsonDocument(
        "gemini-cli",
        filePath,
        fallbackId,
        text,
        stat.mtimeMs,
        options.nowEpochMs,
      );
      if (session) sessions.push(session);
    }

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
