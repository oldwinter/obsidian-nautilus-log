import type { LocalHostPort } from "../../host/host-port";
import type { AgentCollector, ProviderCatalogEntry } from "../collector-types";
import {
  createDirectorySessionCollector,
  createSqliteSessionCollector,
  DEFAULT_SQLITE_SESSION_QUERIES,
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

/**
 * 6. OpenCode collector (`~/.local/share/opencode/opencode.db` + fallback storage JSON)
 */
export const opencodeCollector: AgentCollector = createSqliteSessionCollector({
  catalog: OSS_PROVIDER_CATALOG[0]!,
  resolveDbPaths: async (host: LocalHostPort) => {
    const primary = host.joinPath(host.homedir(), ".local", "share", "opencode", "opencode.db");
    return (await host.pathExists(primary)) ? [primary] : [];
  },
  queries: DEFAULT_SQLITE_SESSION_QUERIES,
  fallbackJsonRoots: (host) => [
    host.joinPath(host.homedir(), ".local", "share", "opencode", "storage", "session"),
  ],
});

/**
 * 7. Hermes collector (`$HERMES_HOME` fallback `~/.hermes`)
 */
export const hermesCollector: AgentCollector = createDirectorySessionCollector({
  catalog: OSS_PROVIDER_CATALOG[1]!,
  resolveRoots: (host) => {
    const customHome = host.getEnv("HERMES_HOME");
    const base = customHome && customHome.trim().length > 0
      ? customHome.trim()
      : host.joinPath(host.homedir(), ".hermes");
    return [host.joinPath(base, "sessions"), base];
  },
  extensions: [".jsonl", ".json"],
});

/**
 * 8. Grok Bot collector (`~/Library/Application Support/Grok Bot/sand-client-persistence`)
 */
export const grokBotCollector: AgentCollector = createDirectorySessionCollector({
  catalog: OSS_PROVIDER_CATALOG[2]!,
  resolveRoots: (host) => [
    host.joinPath(host.homedir(), "Library", "Application Support", "Grok Bot", "sand-client-persistence"),
    host.joinPath(host.homedir(), ".config", "grok-bot", "sand-client-persistence"),
  ],
  extensions: [".json", ".jsonl"],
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
