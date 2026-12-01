import type { LocalHostPort } from "../../host/host-port";
import type { AgentCollector, ProviderCatalogEntry } from "../collector-types";
import {
  createDirectorySessionCollector,
  createSqliteSessionCollector,
  DEFAULT_SQLITE_SESSION_QUERIES,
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

export const deepseekHarnessCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[0]!,
  resolveRoots: (host) => [host.joinPath(host.homedir(), ".dsh", "sessions")],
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

export const orcaCollector: AgentCollector = createDirectorySessionCollector({
  catalog: CN_PROVIDER_CATALOG[9]!,
  resolveRoots: (host) => [
    host.joinPath(host.homedir(), ".orca", "sessions"),
    host.joinPath(host.homedir(), ".orca"),
  ],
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
