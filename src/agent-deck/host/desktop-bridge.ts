/// <reference types="node" />
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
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

const DEFAULT_READ_SLICE_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_SPAWN_TIMEOUT_MS = 15_000;
const DEFAULT_SPAWN_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_FILES = 2_000;

interface SqliteStatementLike {
  all(...params: readonly unknown[]): readonly Record<string, unknown>[];
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface SqliteModuleLike {
  readonly DatabaseSync?: new (
    location: string,
    options?: Readonly<{ readonly readOnly?: boolean; readonly open?: boolean }>,
  ) => SqliteDatabaseLike;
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
        return Object.freeze({
          text: buffer.subarray(0, bytesRead).toString("utf8"),
          bytesRead,
          nextOffsetBytes: startOffset + bytesRead,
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
        const result: HostDirEntry[] = entries.map((entry) =>
          Object.freeze({
            name: entry.name,
            path: path.join(dirPath, entry.name),
            isFile: entry.isFile(),
            isDirectory: entry.isDirectory(),
          }),
        );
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

      const walk = async (currentDir: string, depth: number): Promise<void> => {
        if (depth > maxDepth || collected.length >= maxFiles) return;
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

      let sqliteMod: SqliteModuleLike;
      try {
        sqliteMod = (await import("node:sqlite")) as unknown as SqliteModuleLike;
      } catch (error) {
        return Object.freeze({
          ok: false,
          reason: "sqlite-unavailable",
          detail: error instanceof Error ? error.message : String(error),
        });
      }

      const DatabaseCtor = sqliteMod.DatabaseSync;
      if (typeof DatabaseCtor !== "function") {
        return Object.freeze({ ok: false, reason: "sqlite-unavailable" });
      }

      let db: SqliteDatabaseLike | undefined;
      try {
        db = new DatabaseCtor(dbPath, { readOnly: true });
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
    },

    async spawnLocal(
      command: string,
      args: readonly string[],
      options: HostSpawnOptions = {},
    ): Promise<HostSpawnResult> {
      const timeoutMs = options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_SPAWN_MAX_OUTPUT_BYTES;

      return new Promise<HostSpawnResult>((resolve) => {
        let settled = false;
        let timedOut = false;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(command, [...args], {
            shell: false,
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.env
              ? { env: { ...(typeof process !== "undefined" ? process.env : {}), ...options.env } }
              : {}),
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (error) {
          resolve(
            Object.freeze({
              ok: false,
              exitCode: null,
              stdout: "",
              stderr: error instanceof Error ? error.message : String(error),
              timedOut: false,
              errorCode: "spawn-failed",
            }),
          );
          return;
        }

        const finish = (exitCode: number | null, errorCode?: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(
            Object.freeze({
              ok: !timedOut && errorCode === undefined && exitCode === 0,
              exitCode,
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
              timedOut,
              ...(errorCode !== undefined ? { errorCode } : {}),
            }),
          );
        };

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore kill error
          }
          finish(null, "timeout");
        }, timeoutMs);

        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdoutBytes >= maxOutputBytes) return;
          const remaining = maxOutputBytes - stdoutBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          stdoutChunks.push(slice);
          stdoutBytes += slice.length;
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderrBytes >= maxOutputBytes) return;
          const remaining = maxOutputBytes - stderrBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        });

        child.on("error", (err: NodeJS.ErrnoException) => {
          finish(null, err.code ?? "spawn-error");
        });

        child.on("close", (code) => {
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
