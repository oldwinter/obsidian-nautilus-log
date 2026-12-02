/// <reference types="node" />
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { builtinModules, createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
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

function formatSqliteLiteral(param: unknown): string | undefined {
  if (param === null || param === undefined) return "NULL";
  if (typeof param === "number") return Number.isFinite(param) ? String(param) : undefined;
  if (typeof param === "boolean") return param ? "1" : "0";
  if (typeof param === "string") {
    if (param.includes("\0")) return undefined;
    return `'${param.replaceAll("'", "''")}'`;
  }
  return undefined;
}

/**
 * Safely substitutes `?` placeholders with SQLite-quoted literals for the read-only `sqlite3` CLI fallback.
 * Returns `undefined` fail-closed on parameter count mismatch or unsupported parameter types.
 */
export function interpolateSqliteParamsReadOnly(
  sql: string,
  params: readonly unknown[],
): string | undefined {
  if (params.length === 0) return sql;
  let index = 0;
  let failed = false;
  const result = sql.replace(/\?/g, () => {
    if (index >= params.length) {
      failed = true;
      return "?";
    }
    const literal = formatSqliteLiteral(params[index++]);
    if (literal === undefined) {
      failed = true;
      return "?";
    }
    return literal;
  });
  if (failed || index !== params.length) return undefined;
  return result;
}

const DEFAULT_READ_SLICE_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_ZSTD_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_SPAWN_TIMEOUT_MS = 15_000;
const DEFAULT_SPAWN_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_FILES = 2_000;

interface ZlibModuleLike {
  readonly zstdDecompress?: (
    buffer: Uint8Array,
    options: Readonly<{ readonly maxOutputLength?: number }>,
    callback: (error: Error | null, result: Buffer) => void,
  ) => void;
  readonly zstdDecompressSync?: (
    buffer: Uint8Array,
    options?: Readonly<{ readonly maxOutputLength?: number }>,
  ) => Buffer;
}

interface SqliteStatementLike {
  all(...params: readonly unknown[]): readonly Record<string, unknown>[];
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  exec?(sql: string): void;
  close(): void;
}

interface SqliteModuleLike {
  readonly DatabaseSync?: new (
    location: string,
    options?: Readonly<{ readonly readOnly?: boolean; readonly open?: boolean; readonly timeout?: number }>,
  ) => SqliteDatabaseLike;
}

let cachedZlibModule: ZlibModuleLike | null | undefined;
/**
 * Loads `node:zlib` through Node's synchronous CJS require, matching `node:sqlite`. A dynamic ESM
 * `import("node:...")` in the renderer makes Chromium's module loader log CORS +
 * `net::ERR_FAILED` before the promise settles.
 */
function loadZlibModule(): Promise<ZlibModuleLike | undefined> {
  if (cachedZlibModule !== undefined) return Promise.resolve(cachedZlibModule ?? undefined);
  cachedZlibModule = null;
  const requireFn = nodeRequire();
  if (!requireFn) return Promise.resolve(undefined);
  try {
    const mod = requireFn("node:zlib") as ZlibModuleLike | undefined;
    if (
      mod
      && (typeof mod.zstdDecompress === "function" || typeof mod.zstdDecompressSync === "function")
    ) {
      cachedZlibModule = mod;
    }
  } catch {
    // Runtime without zstd support: callers fall back to reporting the file as unreadable.
  }
  return Promise.resolve(cachedZlibModule ?? undefined);
}

function nodeRequire(): ((id: string) => unknown) | undefined {
  const globalRequire = (globalThis as { require?: unknown }).require;
  if (typeof globalRequire === "function") return globalRequire as (id: string) => unknown;
  try {
    const base = typeof process !== "undefined" && typeof process.cwd === "function"
      ? `${process.cwd()}/`
      : undefined;
    if (!base) return undefined;
    return createRequire(base) as (id: string) => unknown;
  } catch {
    return undefined;
  }
}

let cachedSqliteModule: SqliteModuleLike | null | undefined;
/**
 * Loads `node:sqlite` through Node's synchronous CJS require only when the runtime actually
 * ships it in `builtinModules`. Never uses a dynamic ESM import of that specifier in the renderer:
 * Chromium's module loader logs a CORS + `net::ERR_FAILED` error even when the promise is caught.
 */
function loadSqliteModule(): Promise<SqliteModuleLike | undefined> {
  if (cachedSqliteModule !== undefined) return Promise.resolve(cachedSqliteModule ?? undefined);
  cachedSqliteModule = null;
  const shipsSqlite = builtinModules.includes("sqlite")
    || builtinModules.includes("node:sqlite");
  if (!shipsSqlite) return Promise.resolve(undefined);
  const requireFn = nodeRequire();
  if (!requireFn) return Promise.resolve(undefined);
  try {
    const mod = requireFn("node:sqlite") as SqliteModuleLike | undefined;
    if (mod && typeof mod.DatabaseSync === "function") cachedSqliteModule = mod;
  } catch {
    // Experimental flag missing or the runtime rejects the builtin: fall back to the CLI.
  }
  return Promise.resolve(cachedSqliteModule ?? undefined);
}

/**
 * Returns a byte length <= `length` that does not split a trailing incomplete multi-byte
 * UTF-8 sequence when reading a non-EOF slice of a file (`P1-9`).
 */
export function trimIncompleteTrailingUtf8(
  buffer: Uint8Array,
  length: number,
  isEof: boolean,
): number {
  if (isEof || length <= 0) return Math.max(0, length);
  let leadIdx = length - 1;
  while (leadIdx >= 0 && length - leadIdx < 4 && (buffer[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1;
  }
  if (leadIdx <= 0) return length;
  const lead = buffer[leadIdx]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  const available = length - leadIdx;
  return available < expectedLen ? leadIdx : length;
}

function detectPlatform(): HostPlatform {
  try {
    const raw = os.platform();
    if (raw === "darwin" || raw === "win32" || raw === "linux") return raw;
  } catch {
    // Fallback when sandboxed
  }
  return "linux";
}

function normalizeExtensions(extensions?: readonly string[]): ReadonlySet<string> | undefined {
  if (!extensions || extensions.length === 0) return undefined;
  return new Set(extensions.map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`)));
}

/**
 * Desktop-only Node bridge strictly scoped by ADR `docs/decisions/agent-deck-desktop-host-boundary.md`.
 * Performs ZERO disk, SQLite, or process I/O at import or construction time.
 */
const POSIX_EXTRA_PATH_SEGMENTS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
] as const;

const POSIX_HOME_RELATIVE_BIN_SEGMENTS = [
  ".local/bin",
  ".local/share/mise/shims",
  ".volta/bin",
  ".npm-global/bin",
  ".cargo/bin",
] as const;

/**
 * Augments POSIX `PATH` with common user/Homebrew tool directories (appending only entries
 * not already present so existing `PATH` precedence is strictly preserved).
 * Needed when Obsidian Desktop is launched from macOS Finder with a minimal `/usr/bin:/bin` PATH.
 */
export function augmentPosixPath(
  existingPath: string | undefined,
  homeDir: string,
  platform: HostPlatform = detectPlatform(),
): string {
  if (platform === "win32") return existingPath ?? "";
  const rawSegments = (existingPath ?? "")
    .split(":")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const seen = new Set(rawSegments);
  const cleanHome = homeDir.replace(/\/+$/, "");
  const extras = [
    ...POSIX_EXTRA_PATH_SEGMENTS,
    ...(cleanHome ? POSIX_HOME_RELATIVE_BIN_SEGMENTS.map((rel) => `${cleanHome}/${rel}`) : []),
  ];
  for (const dir of extras) {
    if (!seen.has(dir)) {
      seen.add(dir);
      rawSegments.push(dir);
    }
  }
  return rawSegments.join(":");
}

export function formatSpawnErrorMessage(command: string, errorCode?: string, fallback?: string): string {
  if (errorCode === "ENOENT") {
    return `Command not found in PATH: ${command}`;
  }
  return fallback ?? errorCode ?? "spawn-error";
}

function buildSpawnEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  overrideEnv: Readonly<Record<string, string>> | undefined,
  homeDir: string,
  platform: HostPlatform,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv, ...(overrideEnv ?? {}) };
  if (platform !== "win32") {
    merged.PATH = augmentPosixPath(merged.PATH, homeDir, platform);
  }
  return merged;
}

export function createDesktopHostPort(): LocalHostPort {
  const platform = detectPlatform();

  const port: LocalHostPort = {
    isDesktop: true,
    platform,

    homedir(): string {
      try {
        return os.homedir();
      } catch {
        return "";
      }
    },

    getEnv(name: string): string | undefined {
      if (typeof process === "undefined" || !process.env) return undefined;
      return process.env[name];
    },

    joinPath(...segments: readonly string[]): string {
      return path.join(...segments);
    },

    resolvePath(...segments: readonly string[]): string {
      return path.resolve(...segments);
    },

    dirname(filePath: string): string {
      return path.dirname(filePath);
    },

    basename(filePath: string): string {
      return path.basename(filePath);
    },

    async pathExists(targetPath: string): Promise<boolean> {
      try {
        await fsp.access(targetPath, fs.constants.F_OK);
        return true;
      } catch {
        return false;
      }
    },

    async stat(targetPath: string): Promise<HostFileStat | undefined> {
      try {
        const info = await fsp.stat(targetPath);
        return Object.freeze({
          isFile: info.isFile(),
          isDirectory: info.isDirectory(),
          sizeBytes: info.size,
          mtimeMs: info.mtimeMs,
        });
      } catch {
        return undefined;
      }
    },

    async readText(targetPath: string): Promise<string | undefined> {
      try {
        return await fsp.readFile(targetPath, "utf8");
      } catch {
        return undefined;
      }
    },

    async readZstdText(
      targetPath: string,
      maxBytes = DEFAULT_ZSTD_MAX_OUTPUT_BYTES,
    ): Promise<string | undefined> {
      const safeMaxBytes =
        typeof maxBytes === "number" && Number.isFinite(maxBytes)
          ? Math.max(1, Math.min(32 * 1024 * 1024, Math.floor(maxBytes)))
          : DEFAULT_ZSTD_MAX_OUTPUT_BYTES;
      try {
        const info = await fsp.stat(targetPath);
        if (!info.isFile() || info.size > safeMaxBytes) return undefined;
        const zlibMod = await loadZlibModule();
        if (typeof zlibMod?.zstdDecompress === "function") {
          const compressed = await fsp.readFile(targetPath);
          if (compressed.length > safeMaxBytes) return undefined;
          const out = await new Promise<Buffer>((resolve, reject) => {
            zlibMod.zstdDecompress!(compressed, { maxOutputLength: safeMaxBytes }, (err, result) => {
              if (err) reject(err);
              else resolve(result);
            });
          });
          return out.toString("utf8");
        }
        if (typeof zlibMod?.zstdDecompressSync === "function") {
          const compressed = await fsp.readFile(targetPath);
          if (compressed.length > safeMaxBytes) return undefined;
          const out = zlibMod.zstdDecompressSync(compressed, { maxOutputLength: safeMaxBytes });
          return out.toString("utf8");
        }
        const cli = await port.spawnLocal("zstd", ["-dc", "--", targetPath], {
          timeoutMs: 5_000,
          maxOutputBytes: safeMaxBytes,
          abortOnOverflow: true,
        });
        return cli.ok && !cli.truncated ? cli.stdout : undefined;
      } catch {
        return undefined;
      }
    },

    async readSlice(
      targetPath: string,
      offsetBytes: number,
      maxBytes = DEFAULT_READ_SLICE_MAX_BYTES,
    ): Promise<HostReadSliceResult | undefined> {
      let handle: fsp.FileHandle | undefined;
      try {
        handle = await fsp.open(targetPath, "r");
        const info = await handle.stat();
        if (!info.isFile()) return undefined;
        const safeOffset = Math.max(0, Math.floor(offsetBytes));
        const truncated = safeOffset > info.size;
        const startOffset = truncated ? 0 : safeOffset;
        const remaining = Math.max(0, info.size - startOffset);
        const toRead = Math.min(remaining, Math.max(1, Math.floor(maxBytes)));
        if (toRead === 0) {
          return Object.freeze({
            text: "",
            bytesRead: 0,
            nextOffsetBytes: startOffset,
            totalSizeBytes: info.size,
            mtimeMs: info.mtimeMs,
            truncated,
          });
        }
        const buffer = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await handle.read(buffer, 0, toRead, startOffset);
        const reachedEof = startOffset + bytesRead >= info.size;
        const safeBytesRead = trimIncompleteTrailingUtf8(buffer, bytesRead, reachedEof);
        return Object.freeze({
          text: buffer.subarray(0, safeBytesRead).toString("utf8"),
          bytesRead: safeBytesRead,
          nextOffsetBytes: startOffset + safeBytesRead,
          totalSizeBytes: info.size,
          mtimeMs: info.mtimeMs,
          truncated,
        });
      } catch {
        return undefined;
      } finally {
        await handle?.close().catch(() => undefined);
      }
    },

    async writeTextAtomic(targetPath: string, content: string): Promise<boolean> {
      const parent = path.dirname(targetPath);
      const tmpPath = path.join(
        parent,
        `.${path.basename(targetPath)}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      try {
        await fsp.mkdir(parent, { recursive: true });
        await fsp.writeFile(tmpPath, content, "utf8");
        await fsp.rename(tmpPath, targetPath);
        return true;
      } catch {
        await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
        return false;
      }
    },

    async readdir(dirPath: string): Promise<readonly HostDirEntry[]> {
      try {
        const entries = await fsp.readdir(dirPath, { withFileTypes: true });
        const result: HostDirEntry[] = [];
        for (const entry of entries) {
          const fullPath = path.join(dirPath, entry.name);
          let isFile = entry.isFile();
          let isDirectory = entry.isDirectory();
          if (entry.isSymbolicLink()) {
            try {
              const targetStat = await fsp.stat(fullPath);
              isFile = targetStat.isFile();
              isDirectory = targetStat.isDirectory();
            } catch {
              // Broken symlink or symlink loop — skip safely
              continue;
            }
          }
          result.push(
            Object.freeze({
              name: entry.name,
              path: fullPath,
              isFile,
              isDirectory,
            }),
          );
        }
        result.sort((a, b) => a.name.localeCompare(b.name));
        return Object.freeze(result);
      } catch {
        return Object.freeze([]);
      }
    },

    async listFilesRecursive(
      dirPath: string,
      options: ListFilesRecursiveOptions = {},
    ): Promise<readonly string[]> {
      const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
      const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
      const extFilter = normalizeExtensions(options.extensions);
      const collected: string[] = [];
      const visitedDirs = new Set<string>();

      const walk = async (currentDir: string, depth: number): Promise<void> => {
        if (depth > maxDepth || collected.length >= maxFiles) return;
        try {
          const dirStat = await fsp.stat(currentDir);
          if (!dirStat.isDirectory()) return;
          const dirKey =
            dirStat.ino !== 0
              ? `${dirStat.dev}:${dirStat.ino}`
              : await fsp.realpath(currentDir).catch(() => path.resolve(currentDir));
          if (visitedDirs.has(dirKey)) return;
          visitedDirs.add(dirKey);
        } catch {
          return;
        }
        const entries = await port.readdir(currentDir);
        for (const entry of entries) {
          if (collected.length >= maxFiles) break;
          if (entry.isDirectory) {
            if (entry.name === "node_modules" || entry.name === ".git") continue;
            await walk(entry.path, depth + 1);
          } else if (entry.isFile) {
            if (extFilter) {
              const ext = path.extname(entry.name).toLowerCase();
              if (!extFilter.has(ext)) continue;
            }
            collected.push(entry.path);
          }
        }
      };

      await walk(dirPath, 0);
      return Object.freeze(collected);
    },

    async querySqliteReadOnly(
      dbPath: string,
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<HostSqliteQueryResult> {
      const exists = await port.pathExists(dbPath);
      if (!exists) return Object.freeze({ ok: false, reason: "file-missing" });

      const sqliteMod = await loadSqliteModule();

      const DatabaseCtor = sqliteMod?.DatabaseSync;
      if (typeof DatabaseCtor === "function") {
        let db: SqliteDatabaseLike | undefined;
        try {
          db = new DatabaseCtor(dbPath, { readOnly: true, timeout: 1_500 });
          if (typeof db.exec === "function") {
            try {
              db.exec("PRAGMA busy_timeout = 1500");
            } catch {
              // Ignore if read-only build disallows PRAGMA exec
            }
          }
          const statement = db.prepare(sql);
          const rows = statement.all(...params).map((row) => Object.freeze({ ...row }));
          return Object.freeze({ ok: true, rows: Object.freeze(rows) });
        } catch (error) {
          return Object.freeze({
            ok: false,
            reason: "query-failed",
            detail: error instanceof Error ? error.message : String(error),
          });
        } finally {
          try {
            db?.close();
          } catch {
            // Ignore close errors
          }
        }
      }

      // Fallback when running inside Electron builds without Node 22.5+ `node:sqlite`:
      // invoke system `sqlite3 -readonly -cmd ".timeout 1500" -json` with `shell: false` (P2-13, P1-10).
      const finalSql = interpolateSqliteParamsReadOnly(sql, params);
      if (!finalSql) {
        return Object.freeze({
          ok: false,
          reason: "query-failed",
          detail: "Unsupported SQLite fallback query parameters",
        });
      }
      const cli = await port.spawnLocal(
        "sqlite3",
        ["-readonly", "-cmd", ".timeout 1500", "-json", dbPath, finalSql],
        { timeoutMs: 5_000, maxOutputBytes: 8 * 1024 * 1024 },
      );
      if (!cli.ok) {
        if (cli.errorCode === "ENOENT") {
          return Object.freeze({
            ok: false,
            reason: "sqlite-unavailable",
            detail: "Neither node:sqlite nor sqlite3 CLI is available",
          });
        }
        return Object.freeze({
          ok: false,
          reason: "query-failed",
          detail: cli.stderr || cli.errorCode || `sqlite3 exited ${String(cli.exitCode)}`,
        });
      }
      try {
        const rawText = cli.stdout.trim();
        if (!rawText) return Object.freeze({ ok: true, rows: Object.freeze([]) });
        const parsed = JSON.parse(rawText) as unknown;
        if (!Array.isArray(parsed)) {
          return Object.freeze({ ok: false, reason: "query-failed", detail: "Unexpected sqlite3 JSON output" });
        }
        const rows = parsed
          .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item))
          .map((row) => Object.freeze({ ...row }));
        return Object.freeze({ ok: true, rows: Object.freeze(rows) });
      } catch (error) {
        return Object.freeze({
          ok: false,
          reason: "query-failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async spawnLocal(
      command: string,
      args: readonly string[],
      options: HostSpawnOptions = {},
    ): Promise<HostSpawnResult> {
      const timeoutMs = options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_SPAWN_MAX_OUTPUT_BYTES;
      const signal = options.signal;

      if (signal?.aborted) {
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

      return new Promise<HostSpawnResult>((resolve) => {
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let truncated = false;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

        let child: ReturnType<typeof spawn>;
        try {
          const spawnEnv = buildSpawnEnv(
            typeof process !== "undefined" ? process.env : {},
            options.env,
            os.homedir(),
            platform,
          );
          child = spawn(command, [...args], {
            shell: false,
            ...(options.cwd ? { cwd: options.cwd } : {}),
            env: spawnEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (error) {
          const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
          resolve(
            Object.freeze({
              ok: false,
              exitCode: null,
              stdout: "",
              stderr: formatSpawnErrorMessage(
                command,
                errCode,
                error instanceof Error ? error.message : String(error),
              ),
              timedOut: false,
              errorCode: errCode ?? "spawn-failed",
            }),
          );
          return;
        }

        let childExited = false;
        const clearSigkillTimer = (): void => {
          if (sigkillTimer !== undefined) {
            clearTimeout(sigkillTimer);
            sigkillTimer = undefined;
          }
        };

        const terminateChild = (): void => {
          if (childExited) return;
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore kill error
          }
          if (sigkillTimer === undefined) {
            sigkillTimer = setTimeout(() => {
              sigkillTimer = undefined;
              if (childExited) return;
              try {
                if (child.exitCode === null && child.signalCode === null) {
                  child.kill("SIGKILL");
                }
              } catch {
                // Ignore SIGKILL error
              }
            }, 1_500);
            if (typeof (sigkillTimer as { unref?: () => void }).unref === "function") {
              (sigkillTimer as { unref: () => void }).unref();
            }
          }
        };

        const onAbort = (): void => {
          aborted = true;
          terminateChild();
          finish(null, "aborted");
        };

        const finish = (exitCode: number | null, errorCode?: string, stderrFallback?: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (childExited) clearSigkillTimer();
          signal?.removeEventListener("abort", onAbort);
          const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
          resolve(
            Object.freeze({
              ok: !timedOut && !aborted && errorCode === undefined && exitCode === 0,
              exitCode,
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: rawStderr || stderrFallback || "",
              timedOut,
              ...(aborted ? { aborted: true } : {}),
              ...(truncated ? { truncated: true } : {}),
              ...(errorCode !== undefined ? { errorCode } : {}),
            }),
          );
        };

        signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          timedOut = true;
          terminateChild();
          finish(null, "timeout");
        }, timeoutMs);

        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdoutBytes + chunk.length > maxOutputBytes) {
            truncated = true;
            if (options.abortOnOverflow) {
              terminateChild();
              finish(null, "output-limit-exceeded");
              return;
            }
          }
          if (stdoutBytes >= maxOutputBytes) return;
          const remaining = maxOutputBytes - stdoutBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          stdoutChunks.push(slice);
          stdoutBytes += slice.length;
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderrBytes + chunk.length > maxOutputBytes) {
            truncated = true;
          }
          if (stderrBytes >= maxOutputBytes) return;
          const remaining = maxOutputBytes - stderrBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        });

        child.on("error", (err: NodeJS.ErrnoException) => {
          childExited = true;
          clearSigkillTimer();
          const code = err.code ?? "spawn-error";
          finish(null, code, formatSpawnErrorMessage(command, err.code, err.message));
        });

        child.on("exit", () => {
          childExited = true;
          clearSigkillTimer();
        });

        child.on("close", (code) => {
          childExited = true;
          clearSigkillTimer();
          finish(code);
        });
      });
    },

    async openExternalPath(targetPath: string): Promise<boolean> {
      const cmd = platform === "darwin" ? "open" : platform === "win32" ? "explorer" : "xdg-open";
      const result = await port.spawnLocal(cmd, [targetPath], { timeoutMs: 5_000 });
      return result.ok;
    },
  };

  return Object.freeze(port);
}
