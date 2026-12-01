import type {
  HostDirEntry,
  HostFileStat,
  HostReadSliceResult,
  HostSpawnResult,
  HostSqliteQueryResult,
  LocalHostPort,
} from "./host-port";

/**
 * Zero-throw no-op LocalHostPort for non-desktop / mobile Obsidian hosts.
 */
export function createMobileNoopHostPort(): LocalHostPort {
  return Object.freeze({
    isDesktop: false,
    platform: "mobile" as const,
    homedir: () => "",
    getEnv: () => undefined,
    joinPath: (...segments: readonly string[]) => segments.filter(Boolean).join("/"),
    resolvePath: (...segments: readonly string[]) => segments.filter(Boolean).join("/"),
    dirname: (filePath: string) => {
      const idx = filePath.lastIndexOf("/");
      return idx <= 0 ? "" : filePath.slice(0, idx);
    },
    basename: (filePath: string) => {
      const idx = filePath.lastIndexOf("/");
      return idx < 0 ? filePath : filePath.slice(idx + 1);
    },
    pathExists: async () => false,
    stat: async (): Promise<HostFileStat | undefined> => undefined,
    readText: async () => undefined,
    readZstdText: async () => undefined,
    readSlice: async (): Promise<HostReadSliceResult | undefined> => undefined,
    writeTextAtomic: async () => false,
    readdir: async (): Promise<readonly HostDirEntry[]> => Object.freeze([]),
    listFilesRecursive: async (): Promise<readonly string[]> => Object.freeze([]),
    querySqliteReadOnly: async (): Promise<HostSqliteQueryResult> =>
      Object.freeze({ ok: false, reason: "sqlite-unavailable" }),
    spawnLocal: async (): Promise<HostSpawnResult> =>
      Object.freeze({
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "Local process spawning is unavailable on mobile.",
        timedOut: false,
        errorCode: "UNSUPPORTED_PLATFORM",
      }),
    openExternalPath: async () => false,
  });
}
