export type HostPlatform = "darwin" | "linux" | "win32" | "mobile";

export interface HostFileStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface HostDirEntry {
  readonly name: string;
  readonly path: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
}

export interface HostReadSliceResult {
  readonly text: string;
  readonly bytesRead: number;
  readonly nextOffsetBytes: number;
  readonly totalSizeBytes: number;
  readonly mtimeMs: number;
  readonly truncated: boolean;
}

export type HostSqliteQueryResult =
  | Readonly<{
      readonly ok: true;
      readonly rows: readonly Readonly<Record<string, unknown>>[];
    }>
  | Readonly<{
      readonly ok: false;
      readonly reason: "sqlite-unavailable" | "file-missing" | "query-failed";
      readonly detail?: string;
    }>;

export interface HostSpawnOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly abortOnOverflow?: boolean;
  readonly signal?: AbortSignal;
}

export interface HostSpawnResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted?: boolean;
  readonly truncated?: boolean;
  readonly errorCode?: string;
}

export interface ListFilesRecursiveOptions {
  readonly maxDepth?: number;
  readonly extensions?: readonly string[];
  readonly maxFiles?: number;
}

/**
 * Local-only host abstraction bridging desktop filesystem, read-only SQLite, and local CLI processes.
 * Zero network primitives exist on this interface; non-desktop hosts bind MobileNoopHostPort
 * and offline unit tests bind MemoryHostPort.
 */
export interface LocalHostPort {
  readonly isDesktop: boolean;
  readonly platform: HostPlatform;
  homedir(): string;
  getEnv(name: string): string | undefined;
  joinPath(...segments: readonly string[]): string;
  resolvePath(...segments: readonly string[]): string;
  dirname(filePath: string): string;
  basename(filePath: string): string;
  pathExists(targetPath: string): Promise<boolean>;
  stat(targetPath: string): Promise<HostFileStat | undefined>;
  readText(targetPath: string): Promise<string | undefined>;
  readZstdText?(targetPath: string, maxBytes?: number): Promise<string | undefined>;
  readSlice(
    targetPath: string,
    offsetBytes: number,
    maxBytes?: number,
  ): Promise<HostReadSliceResult | undefined>;
  writeTextAtomic(targetPath: string, content: string): Promise<boolean>;
  readdir(dirPath: string): Promise<readonly HostDirEntry[]>;
  listFilesRecursive(
    dirPath: string,
    options?: ListFilesRecursiveOptions,
  ): Promise<readonly string[]>;
  querySqliteReadOnly(
    dbPath: string,
    sql: string,
    params?: readonly unknown[],
  ): Promise<HostSqliteQueryResult>;
  spawnLocal(
    command: string,
    args: readonly string[],
    options?: HostSpawnOptions,
  ): Promise<HostSpawnResult>;
  openExternalPath(targetPath: string): Promise<boolean>;
}
