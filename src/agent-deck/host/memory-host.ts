import type {
  HostDirEntry,
  HostFileStat,
  HostPlatform,
  HostReadSliceResult,
  HostSpawnOptions,
  HostSpawnResult,
  HostSqliteQueryResult,
  ListFilesRecursiveOptions,
  LocalHostPort,
} from "./host-port";

interface VirtualFile {
  content: string;
  mtimeMs: number;
}

export type MemorySqliteHandler = (
  sql: string,
  params: readonly unknown[],
) => readonly Readonly<Record<string, unknown>>[];

export type MemorySpawnHandler = (
  command: string,
  args: readonly string[],
  options?: HostSpawnOptions,
) => HostSpawnResult | Promise<HostSpawnResult>;

function normalizePath(raw: string): string {
  const replaced = raw.replaceAll("\\", "/");
  const isAbs = replaced.startsWith("/");
  const parts = replaced.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return (isAbs ? "/" : "") + stack.join("/");
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function sliceUtf8Bytes(text: string, offsetBytes: number, maxBytes: number): { text: string; bytesRead: number; totalSizeBytes: number } {
  const bytes = new TextEncoder().encode(text);
  const totalSizeBytes = bytes.byteLength;
  const start = Math.min(totalSizeBytes, Math.max(0, offsetBytes));
  const end = Math.min(totalSizeBytes, start + Math.max(0, maxBytes));
  const slice = bytes.subarray(start, end);
  return {
    text: new TextDecoder().decode(slice),
    bytesRead: slice.byteLength,
    totalSizeBytes,
  };
}

export interface MemoryHostPortOptions {
  readonly homedir?: string;
  readonly platform?: HostPlatform;
  readonly env?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
  readonly defaultMtimeMs?: number;
}

/**
 * Deterministic in-memory LocalHostPort for offline unit and integration tests.
 */
export class MemoryHostPort implements LocalHostPort {
  readonly isDesktop = true;
  readonly platform: HostPlatform;
  readonly #homedir: string;
  readonly #env = new Map<string, string>();
  readonly #files = new Map<string, VirtualFile>();
  readonly #dirs = new Set<string>(["/"]);
  readonly #sqliteHandlers = new Map<string, MemorySqliteHandler>();
  readonly openedPaths: string[] = [];
  #spawnHandler: MemorySpawnHandler | undefined;
  #clockMtime: number;

  constructor(options: MemoryHostPortOptions = {}) {
    this.#homedir = normalizePath(options.homedir ?? "/home/tester");
    this.platform = options.platform ?? "darwin";
    this.#clockMtime = options.defaultMtimeMs ?? 1_760_000_000_000;
    this.#ensureParentDirs(`${this.#homedir}/placeholder`);
    if (options.env) {
      for (const [k, v] of Object.entries(options.env)) this.#env.set(k, v);
    }
    if (options.files) {
      for (const [filePath, content] of Object.entries(options.files)) {
        this.setFile(filePath, content);
      }
    }
  }

  #ensureParentDirs(filePath: string): void {
    const norm = normalizePath(filePath);
    const segments = norm.split("/").filter(Boolean);
    let current = norm.startsWith("/") ? "" : ".";
    for (let i = 0; i < segments.length - 1; i += 1) {
      current = current === "" ? `/${segments[i]}` : `${current}/${segments[i]}`;
      this.#dirs.add(current);
    }
  }

  setFile(filePath: string, content: string, mtimeMs?: number): void {
    const norm = normalizePath(filePath);
    this.#ensureParentDirs(norm);
    this.#files.set(norm, { content, mtimeMs: mtimeMs ?? ++this.#clockMtime });
  }

  appendFile(filePath: string, chunk: string, mtimeMs?: number): void {
    const norm = normalizePath(filePath);
    const existing = this.#files.get(norm);
    this.setFile(norm, (existing?.content ?? "") + chunk, mtimeMs ?? ++this.#clockMtime);
  }

  addDir(dirPath: string): void {
    const norm = normalizePath(dirPath);
    this.#ensureParentDirs(`${norm}/placeholder`);
    this.#dirs.add(norm);
  }

  registerSqlite(dbPath: string, handler: MemorySqliteHandler): void {
    const norm = normalizePath(dbPath);
    if (!this.#files.has(norm)) this.setFile(norm, "SQLite format 3\0");
    this.#sqliteHandlers.set(norm, handler);
  }

  setSpawnHandler(handler: MemorySpawnHandler): void {
    this.#spawnHandler = handler;
  }

  homedir(): string {
    return this.#homedir;
  }

  getEnv(name: string): string | undefined {
    return this.#env.get(name);
  }

  joinPath(...segments: readonly string[]): string {
    return normalizePath(segments.filter((s) => s.length > 0).join("/"));
  }

  resolvePath(...segments: readonly string[]): string {
    const joined = segments.filter((s) => s.length > 0).join("/");
    return normalizePath(joined.startsWith("/") ? joined : `${this.#homedir}/${joined}`);
  }

  dirname(filePath: string): string {
    const norm = normalizePath(filePath);
    const idx = norm.lastIndexOf("/");
    if (idx <= 0) return "/";
    return norm.slice(0, idx);
  }

  basename(filePath: string): string {
    const norm = normalizePath(filePath);
    const idx = norm.lastIndexOf("/");
    return idx < 0 ? norm : norm.slice(idx + 1);
  }

  async pathExists(targetPath: string): Promise<boolean> {
    const norm = normalizePath(targetPath);
    return this.#files.has(norm) || this.#dirs.has(norm);
  }

  async stat(targetPath: string): Promise<HostFileStat | undefined> {
    const norm = normalizePath(targetPath);
    const file = this.#files.get(norm);
    if (file) {
      return Object.freeze({
        isFile: true,
        isDirectory: false,
        sizeBytes: byteLength(file.content),
        mtimeMs: file.mtimeMs,
      });
    }
    if (this.#dirs.has(norm)) {
      return Object.freeze({
        isFile: false,
        isDirectory: true,
        sizeBytes: 0,
        mtimeMs: this.#clockMtime,
      });
    }
    return undefined;
  }

  async readText(targetPath: string): Promise<string | undefined> {
    return this.#files.get(normalizePath(targetPath))?.content;
  }

  async readZstdText(targetPath: string): Promise<string | undefined> {
    return this.#files.get(normalizePath(targetPath))?.content;
  }

  async readSlice(
    targetPath: string,
    offsetBytes: number,
    maxBytes = 2 * 1024 * 1024,
  ): Promise<HostReadSliceResult | undefined> {
    const file = this.#files.get(normalizePath(targetPath));
    if (!file) return undefined;
    const totalSize = byteLength(file.content);
    const safeOffset = Math.max(0, Math.floor(offsetBytes));
    const truncated = safeOffset > totalSize;
    const startOffset = truncated ? 0 : safeOffset;
    const sliced = sliceUtf8Bytes(file.content, startOffset, maxBytes);
    return Object.freeze({
      text: sliced.text,
      bytesRead: sliced.bytesRead,
      nextOffsetBytes: startOffset + sliced.bytesRead,
      totalSizeBytes: sliced.totalSizeBytes,
      mtimeMs: file.mtimeMs,
      truncated,
    });
  }

  async writeTextAtomic(targetPath: string, content: string): Promise<boolean> {
    this.setFile(targetPath, content);
    return true;
  }

  async readdir(dirPath: string): Promise<readonly HostDirEntry[]> {
    const norm = normalizePath(dirPath);
    if (!this.#dirs.has(norm)) return Object.freeze([]);
    const prefix = norm === "/" ? "/" : `${norm}/`;
    const entries = new Map<string, HostDirEntry>();

    for (const dir of this.#dirs) {
      if (!dir.startsWith(prefix) || dir === norm) continue;
      const rest = dir.slice(prefix.length);
      if (rest.includes("/")) continue;
      entries.set(rest, Object.freeze({ name: rest, path: dir, isFile: false, isDirectory: true }));
    }
    for (const filePath of this.#files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      if (rest.includes("/")) continue;
      entries.set(rest, Object.freeze({ name: rest, path: filePath, isFile: true, isDirectory: false }));
    }

    return Object.freeze([...entries.values()].sort((a, b) => a.name.localeCompare(b.name)));
  }

  async listFilesRecursive(
    dirPath: string,
    options: ListFilesRecursiveOptions = {},
  ): Promise<readonly string[]> {
    const norm = normalizePath(dirPath);
    const maxDepth = options.maxDepth ?? 6;
    const maxFiles = options.maxFiles ?? 2_000;
    const extSet = options.extensions?.length
      ? new Set(options.extensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
      : undefined;
    const results: string[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > maxDepth || results.length >= maxFiles) return;
      const entries = await this.readdir(dir);
      for (const entry of entries) {
        if (results.length >= maxFiles) break;
        if (entry.isDirectory) {
          await walk(entry.path, depth + 1);
        } else if (entry.isFile) {
          if (extSet) {
            const dot = entry.name.lastIndexOf(".");
            const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : "";
            if (!extSet.has(ext)) continue;
          }
          results.push(entry.path);
        }
      }
    };
    await walk(norm, 0);
    return Object.freeze(results);
  }

  async querySqliteReadOnly(
    dbPath: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<HostSqliteQueryResult> {
    const norm = normalizePath(dbPath);
    if (!this.#files.has(norm)) {
      return Object.freeze({ ok: false, reason: "file-missing" });
    }
    const handler = this.#sqliteHandlers.get(norm);
    if (!handler) {
      return Object.freeze({ ok: false, reason: "sqlite-unavailable" });
    }
    try {
      const rows = handler(sql, params).map((row) => Object.freeze({ ...row }));
      return Object.freeze({ ok: true, rows: Object.freeze(rows) });
    } catch (error) {
      return Object.freeze({
        ok: false,
        reason: "query-failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async spawnLocal(
    command: string,
    args: readonly string[],
    options?: HostSpawnOptions,
  ): Promise<HostSpawnResult> {
    if (options?.signal?.aborted) {
      return Object.freeze({
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
        errorCode: "aborted",
      });
    }
    if (!this.#spawnHandler) {
      return Object.freeze({
        ok: false,
        exitCode: 127,
        stdout: "",
        stderr: `Command not mocked: ${command}`,
        timedOut: false,
        errorCode: "ENOENT",
      });
    }
    return this.#spawnHandler(command, args, options);
  }

  async openExternalPath(targetPath: string): Promise<boolean> {
    this.openedPaths.push(normalizePath(targetPath));
    return true;
  }
}
