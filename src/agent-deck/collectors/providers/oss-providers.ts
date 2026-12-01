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
  createSqliteSessionCollector,
  DEFAULT_SQLITE_SESSION_QUERIES,
  mapWithConcurrency,
  normalizeLocalWorkspacePath,
  refreshSessionStatusForNow,
  summarizeText,
} from "./provider-helpers";

export const OSS_PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = Object.freeze([
  Object.freeze({
    id: "opencode",
    slug: "opencode",
    displayName: "OpenCode",
    group: "oss",
    isContainerAggregator: false,
    storageHint: "~/.local/share/opencode/opencode.db",
  }),
  Object.freeze({
    id: "hermes",
    slug: "hermes",
    displayName: "Hermes",
    group: "oss",
    isContainerAggregator: false,
    storageHint: "$HERMES_HOME (~/.hermes)",
  }),
  Object.freeze({
    id: "grok-bot",
    slug: "grok-bot",
    displayName: "Grok Bot",
    group: "oss",
    isContainerAggregator: false,
    storageHint: "~/Library/Application Support/Grok Bot/sand-client-persistence",
  }),
  Object.freeze({
    id: "t3-code",
    slug: "t3-code",
    displayName: "T3 Code",
    group: "oss",
    isContainerAggregator: true,
    storageHint: "~/.t3/",
  }),
  Object.freeze({
    id: "muse",
    slug: "muse",
    displayName: "Muse",
    group: "oss",
    isContainerAggregator: false,
    storageHint: "~/Library/Caches/TensorX",
  }),
]);

const OPENCODE_MESSAGE_COUNTS_SQL =
  "(SELECT COUNT(*) FROM part p JOIN message m ON p.message_id = m.id WHERE m.session_id = s.id) AS tool_call_count, (SELECT COUNT(*) FROM message m2 WHERE m2.session_id = s.id AND LOWER(COALESCE(json_extract(m2.data, '$.role'), '')) = 'user') AS user_prompt_count";

const OPENCODE_SQLITE_QUERIES = Object.freeze([
  Object.freeze({
    sql: `SELECT s.id AS session_id, s.parent_id AS parent_session_id, s.title, s.directory AS cwd, s.model, s.tokens_input AS input_tokens, s.tokens_output AS output_tokens, s.tokens_cache_read AS cache_read_tokens, s.tokens_cache_write AS cache_write_tokens, ${OPENCODE_MESSAGE_COUNTS_SQL}, CASE WHEN (s.time_updated - s.time_created) > 14400000 THEN s.time_updated - 900000 ELSE s.time_created END AS started_at, s.time_updated AS updated_at, CASE WHEN s.time_busy IS NOT NULL AND (s.time_idle IS NULL OR s.time_busy > s.time_idle) THEN 'running' ELSE 'completed' END AS status FROM session_v2 s WHERE s.time_archived IS NULL ORDER BY s.time_updated DESC LIMIT 300`,
  }),
  Object.freeze({
    sql: "SELECT id AS session_id, parent_id AS parent_session_id, title, directory AS cwd, model, tokens_input AS input_tokens, tokens_output AS output_tokens, tokens_cache_read AS cache_read_tokens, tokens_cache_write AS cache_write_tokens, CASE WHEN (time_updated - time_created) > 14400000 THEN time_updated - 900000 ELSE time_created END AS started_at, time_updated AS updated_at, CASE WHEN time_busy IS NOT NULL AND (time_idle IS NULL OR time_busy > time_idle) THEN 'running' ELSE 'completed' END AS status FROM session_v2 WHERE time_archived IS NULL ORDER BY time_updated DESC LIMIT 300",
  }),
  Object.freeze({
    sql: "SELECT s.id AS session_id, s.parent_id AS parent_session_id, s.title, s.directory AS cwd, s.model, s.time_created AS started_at, s.time_updated AS updated_at, (SELECT COUNT(*) FROM part p JOIN message m ON p.message_id = m.id WHERE m.session_id = s.id) AS tool_call_count, (SELECT COUNT(*) FROM message m2 WHERE m2.session_id = s.id) AS user_prompt_count FROM session s ORDER BY s.time_updated DESC LIMIT 200",
  }),
  ...DEFAULT_SQLITE_SESSION_QUERIES,
]);

function opencodeDataDirs(host: LocalHostPort): readonly string[] {
  const home = host.homedir();
  const dirs: string[] = [];
  const xdgDataHome = host.getEnv("XDG_DATA_HOME");
  if (xdgDataHome && xdgDataHome.trim().length > 0) {
    dirs.push(host.joinPath(xdgDataHome.trim(), "opencode"));
  }
  dirs.push(host.joinPath(home, ".local", "share", "opencode"));
  dirs.push(host.joinPath(home, "Library", "Application Support", "opencode"));
  const appData = host.getEnv("APPDATA");
  if (appData && appData.trim().length > 0) dirs.push(host.joinPath(appData.trim(), "opencode"));
  const localAppData = host.getEnv("LOCALAPPDATA");
  if (localAppData && localAppData.trim().length > 0) {
    dirs.push(host.joinPath(localAppData.trim(), "opencode"));
  }
  return Object.freeze([...new Set(dirs)]);
}

/**
 * 6. OpenCode collector (`$XDG_DATA_HOME/opencode/opencode.db`,
 * `~/.local/share/opencode/opencode.db`, macOS Application Support, Windows AppData + storage JSON fallback)
 */
export const opencodeCollector: AgentCollector = createSqliteSessionCollector({
  catalog: OSS_PROVIDER_CATALOG[0]!,
  resolveDbPaths: async (host: LocalHostPort) => {
    const found: string[] = [];
    for (const dir of opencodeDataDirs(host)) {
      const candidate = host.joinPath(dir, "opencode.db");
      if (await host.pathExists(candidate)) found.push(candidate);
    }
    return found;
  },
  queries: OPENCODE_SQLITE_QUERIES,
  fallbackJsonRoots: (host) =>
    opencodeDataDirs(host).map((dir) => host.joinPath(dir, "storage", "session")),
});

const HERMES_SQLITE_QUERIES = Object.freeze([
  Object.freeze({
    sql: "SELECT id AS session_id, COALESCE(NULLIF(title, ''), NULLIF(display_name, ''), id) AS title, model, parent_session_id, CASE WHEN (COALESCE(last_activity_at, ended_at, started_at) - started_at) > 14400 THEN COALESCE(last_activity_at, ended_at, started_at) - (MAX(1, MIN(60, COALESCE(message_count, 2) * 2)) * 60) ELSE started_at END AS started_at, COALESCE(last_activity_at, ended_at, started_at) AS updated_at, CASE WHEN (COALESCE(last_activity_at, ended_at, started_at) - started_at) > 14400 THEN MAX(1, MIN(60, COALESCE(message_count, 2) * 2)) ELSE NULL END AS active_minutes, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, COALESCE(NULLIF(cwd, ''), git_repo_root) AS cwd, CASE WHEN ended_at IS NULL AND end_reason IS NULL THEN 'running' ELSE 'completed' END AS status FROM sessions WHERE COALESCE(hidden, 0) = 0 ORDER BY COALESCE(last_activity_at, ended_at, started_at) DESC LIMIT 300",
  }),
  ...DEFAULT_SQLITE_SESSION_QUERIES,
]);

function resolveHermesHome(host: LocalHostPort): string {
  const customHome = host.getEnv("HERMES_HOME");
  return customHome && customHome.trim().length > 0
    ? customHome.trim()
    : host.joinPath(host.homedir(), ".hermes");
}

/**
 * 7. Hermes collector (`$HERMES_HOME/state.db` SQLite + `$HERMES_HOME/sessions/*.jsonl`)
 * Deliberately excludes root `$HERMES_HOME/*.json` config/auth/stamp files to prevent false positives.
 */
export const hermesCollector: AgentCollector = createSqliteSessionCollector({
  catalog: OSS_PROVIDER_CATALOG[1]!,
  resolveDbPaths: async (host: LocalHostPort) => {
    const dbPath = host.joinPath(resolveHermesHome(host), "state.db");
    return (await host.pathExists(dbPath)) ? [dbPath] : [];
  },
  queries: HERMES_SQLITE_QUERIES,
  fallbackJsonRoots: (host) => [host.joinPath(resolveHermesHome(host), "sessions")],
  fallbackExtensions: [".jsonl"],
});

/**
 * 8. Grok Bot collector (`~/Library/Application Support/Grok Bot/sand-client-persistence`)
 * Supports both legacy `.json`/`.jsonl` fixtures and real macOS `.blob` persistence files.
 */
export const grokBotCollector: AgentCollector = Object.freeze({
  catalog: OSS_PROVIDER_CATALOG[2]!,

  async detect(host: LocalHostPort): Promise<boolean> {
    const roots = [
      host.joinPath(host.homedir(), "Library", "Application Support", "Grok Bot", "sand-client-persistence"),
      host.joinPath(host.homedir(), ".config", "grok-bot", "sand-client-persistence"),
    ];
    for (const root of roots) {
      if (await host.pathExists(root)) return true;
    }
    return false;
  },

  async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
    const t0 = Date.now();
    const roots = [
      host.joinPath(host.homedir(), "Library", "Application Support", "Grok Bot", "sand-client-persistence"),
      host.joinPath(host.homedir(), ".config", "grok-bot", "sand-client-persistence"),
    ];
    const existingRoots: string[] = [];
    for (const r of roots) {
      if (await host.pathExists(r)) existingRoots.push(r);
    }
    if (existingRoots.length === 0) {
      return Object.freeze({
        provider: "grok-bot",
        installed: false,
        sessions: Object.freeze([]),
        scannedFiles: 0,
        durationMs: Date.now() - t0,
      });
    }

    const legacyDelegate = createDirectorySessionCollector({
      catalog: OSS_PROVIDER_CATALOG[2]!,
      resolveRoots: () => existingRoots,
      extensions: [".json", ".jsonl"],
    });
    const legacyRes = await legacyDelegate.scan(host, options);
    const sessions: CollectedSession[] = [...legacyRes.sessions];
    let scannedFiles = legacyRes.scannedFiles;

    const store = options.cursorStore instanceof IncrementalJsonlCursorStore ? options.cursorStore : undefined;
    for (const root of existingRoots) {
      const blobs = await host.listFilesRecursive(root, {
        extensions: [".blob"],
        maxDepth: 2,
        ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
      });
      const blobResults = await mapWithConcurrency(blobs, 8, async (blobPath) => {
        const stat = await host.stat(blobPath);
        if (!stat || !stat.isFile || stat.sizeBytes === 0 || stat.sizeBytes > 1_000_000) return [];
        if (options.sinceEpochMs !== undefined && stat.mtimeMs < options.sinceEpochMs) return [];
        scannedFiles += 1;

        const cached = store?.getSessionEntry(blobPath);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.sizeBytes === stat.sizeBytes && cached.sessions) {
          const out: CollectedSession[] = [];
          for (const s of cached.sessions) {
            const refreshed = refreshSessionStatusForNow(s, options.nowEpochMs);
            if (options.sinceEpochMs === undefined || refreshed.lastActiveAtEpochMs >= options.sinceEpochMs) {
              out.push(refreshed);
            }
          }
          return out;
        }

        const rawText = await host.readText(blobPath);
        if (!rawText || !rawText.includes('"rows"')) {
          store?.setSessionEntry(blobPath, {
            mtimeMs: stat.mtimeMs,
            sizeBytes: stat.sizeBytes,
            sessions: Object.freeze([]),
          });
          return [];
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText) as unknown;
        } catch {
          store?.setSessionEntry(blobPath, {
            mtimeMs: stat.mtimeMs,
            sizeBytes: stat.sizeBytes,
            sessions: Object.freeze([]),
          });
          return [];
        }
        const rootObj = asRecord(parsed);
        const valueObj = asRecord(rootObj?.value);
        const rows = Array.isArray(valueObj?.rows) ? valueObj.rows : undefined;
        if (!rows || rows.length === 0) {
          store?.setSessionEntry(blobPath, {
            mtimeMs: stat.mtimeMs,
            sizeBytes: stat.sizeBytes,
            sessions: Object.freeze([]),
          });
          return [];
        }
        const allBuilt: CollectedSession[] = [];
        for (const rawRow of rows) {
          const row = asRecord(rawRow);
          if (!row) continue;
          const id = asString(row.id);
          if (!id) continue;
          const title = asString(row.title) ?? asString(row.name);
          const workspacePath = normalizeLocalWorkspacePath(asString(row.path));
          const createdMs = asEpochMs(row.createdAt) ?? stat.mtimeMs;
          const updatedMs = asEpochMs(row.updatedAt) ?? createdMs;
          const safeStartedMs = updatedMs - createdMs > 4 * 3_600_000
            ? Math.max(createdMs, updatedMs - 10 * 60_000)
            : createdMs;
          const built = buildSessionFromJsonDocument(
            "grok-bot",
            blobPath,
            id,
            JSON.stringify({
              sessionId: id,
              title: title ? summarizeText(title, 64) : id,
              createdAt: safeStartedMs,
              updatedAt: updatedMs,
              ...(workspacePath ? { workspacePath } : {}),
            }),
            stat.mtimeMs,
            options.nowEpochMs,
          );
          if (built) allBuilt.push(built);
        }
        store?.setSessionEntry(blobPath, {
          mtimeMs: stat.mtimeMs,
          sizeBytes: stat.sizeBytes,
          sessions: Object.freeze(allBuilt),
        });
        return allBuilt.filter(
          (built) => options.sinceEpochMs === undefined || built.lastActiveAtEpochMs >= options.sinceEpochMs,
        );
      });
      for (const batch of blobResults) sessions.push(...batch);
    }

    return Object.freeze({
      provider: "grok-bot",
      installed: true,
      sessions: Object.freeze(sessions),
      scannedFiles,
      durationMs: Date.now() - t0,
    });
  },
});

/**
 * 9. T3 Code container aggregator collector (`~/.t3/`)
 */
export const t3CodeCollector: AgentCollector = createDirectorySessionCollector({
  catalog: OSS_PROVIDER_CATALOG[3]!,
  resolveRoots: (host) => [
    host.joinPath(host.homedir(), ".t3", "sessions"),
    host.joinPath(host.homedir(), ".t3"),
  ],
  extensions: [".jsonl", ".json"],
});

/**
 * 10. Muse collector (`~/Library/Caches/TensorX` / `~/.muse`)
 */
export const museCollector: AgentCollector = createDirectorySessionCollector({
  catalog: OSS_PROVIDER_CATALOG[4]!,
  resolveRoots: (host) => [
    host.joinPath(host.homedir(), "Library", "Caches", "TensorX"),
    host.joinPath(host.homedir(), ".muse", "sessions"),
  ],
  extensions: [".json", ".jsonl"],
});

export const OSS_COLLECTORS: readonly AgentCollector[] = Object.freeze([
  opencodeCollector,
  hermesCollector,
  grokBotCollector,
  t3CodeCollector,
  museCollector,
]);
