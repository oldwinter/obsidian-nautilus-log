import type { HostFileStat, LocalHostPort } from "../host/host-port";
import type { CollectedSession, FileByteCursor, IncrementalCursorPort } from "./collector-types";

export interface IncrementalJsonlResult {
  readonly changed: boolean;
  readonly truncated: boolean;
  readonly records: readonly Readonly<Record<string, unknown>>[];
  readonly bytesRead: number;
  readonly cursor: FileByteCursor | undefined;
}

export interface ScanJsonlIncrementalOptions {
  /** Reuse a stat already obtained by the caller to avoid double-stat I/O. */
  readonly stat?: HostFileStat;
  /**
   * When `false`, skips storing raw JSONL objects in `#cachedRecords` (used by
   * incremental session accumulators so retained heap stays O(sessions) instead of O(raw logs)).
   * Defaults to `true` for backwards-compatible raw-record callers.
   */
  readonly retainRawRecords?: boolean;
}

export interface CachedSessionEntry {
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly auxStamp?: string;
  readonly session?: CollectedSession;
  readonly sessions?: readonly CollectedSession[];
  readonly accumulator?: unknown;
  readonly rawStatus?: unknown;
  readonly hasPendingQuestion?: boolean;
  readonly sessionRawStatuses?: readonly Readonly<{
    readonly rawStatus?: unknown;
    readonly hasPendingQuestion?: boolean;
  }>[];
}

interface AuxCacheEntry {
  readonly stamp: string;
  readonly mtimeMs: number;
  readonly value: unknown;
}

/**
 * In-memory byte-offset + mtimeMs cursor store for sub-25ms incremental collector scans.
 * Stores compact parsed-session caches & incremental accumulators by `(mtimeMs, sizeBytes)`
 * so warm polls avoid re-reading and re-parsing unchanged transcripts, JSON, `.zstd`, and SQLite files.
 */
export class IncrementalJsonlCursorStore implements IncrementalCursorPort {
  readonly #cursors = new Map<string, FileByteCursor>();
  readonly #cachedRecords = new Map<string, Readonly<Record<string, unknown>>[]>();
  readonly #sessionCache = new Map<string, CachedSessionEntry>();
  readonly #auxCache = new Map<string, AuxCacheEntry>();

  get(path: string): FileByteCursor | undefined {
    return this.#cursors.get(path);
  }

  set(cursor: FileByteCursor): void {
    this.#cursors.set(cursor.path, Object.freeze({ ...cursor }));
  }

  delete(path: string): void {
    this.#cursors.delete(path);
    this.#cachedRecords.delete(path);
    this.#sessionCache.delete(path);
    this.#auxCache.delete(path);
  }

  clear(): void {
    this.#cursors.clear();
    this.#cachedRecords.clear();
    this.#sessionCache.clear();
    this.#auxCache.clear();
  }

  cachedRecordsFor(path: string): readonly Readonly<Record<string, unknown>>[] {
    return this.#cachedRecords.get(path) ?? Object.freeze([]);
  }

  setCachedRecords(path: string, records: Readonly<Record<string, unknown>>[]): void {
    this.#cachedRecords.set(path, records);
  }

  getSessionEntry(key: string): CachedSessionEntry | undefined {
    return this.#sessionCache.get(key);
  }

  setSessionEntry(key: string, entry: CachedSessionEntry): void {
    this.#sessionCache.set(key, entry);
  }

  deleteSessionEntry(key: string): void {
    this.#sessionCache.delete(key);
  }

  getAuxCache<T>(key: string, stamp: string): T | undefined {
    const entry = this.#auxCache.get(key);
    if (!entry || entry.stamp !== stamp) return undefined;
    return entry.value as T;
  }

  setAuxCache(key: string, stamp: string, value: unknown, mtimeMs: number): void {
    this.#auxCache.set(key, { stamp, value, mtimeMs });
  }

  /**
   * Prunes cached cursors, raw records, and parsed-session entries whose `mtimeMs`
   * fell outside the active history window so long-running sessions stay bounded in memory.
   */
  pruneStale(cutoffEpochMs: number): number {
    let removed = 0;
    for (const [key, cursor] of this.#cursors) {
      if (cursor.mtimeMs < cutoffEpochMs) {
        this.#cursors.delete(key);
        this.#cachedRecords.delete(key);
        removed += 1;
      }
    }
    for (const [key, entry] of this.#sessionCache) {
      if (entry.mtimeMs < cutoffEpochMs) {
        this.#sessionCache.delete(key);
        removed += 1;
      }
    }
    for (const [key, entry] of this.#auxCache) {
      if (entry.mtimeMs < cutoffEpochMs) {
        this.#auxCache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get size(): number {
    return Math.max(this.#cursors.size, this.#sessionCache.size);
  }
}

function detachCarryString(str: string): string {
  const len = str.length;
  if (len === 0) return "";
  if (len <= 4_096) {
    const codes = new Array<number>(len);
    for (let i = 0; i < len; i += 1) codes[i] = str.charCodeAt(i);
    return String.fromCharCode(...codes);
  }
  let out = "";
  const chunk = new Array<number>(4_096);
  for (let offset = 0; offset < len; offset += 4_096) {
    const end = Math.min(len, offset + 4_096);
    const size = end - offset;
    chunk.length = size;
    for (let i = 0; i < size; i += 1) chunk[i] = str.charCodeAt(offset + i);
    out += String.fromCharCode(...chunk);
  }
  return out;
}

function parseJsonLines(
  text: string,
  priorCarry: string,
): Readonly<{
  readonly records: readonly Readonly<Record<string, unknown>>[];
  readonly nextCarry: string;
}> {
  const combined = priorCarry + text;
  if (combined.length === 0) {
    return Object.freeze({ records: Object.freeze([]), nextCarry: "" });
  }
  const hasTrailingNewline = combined.endsWith("\n") || combined.endsWith("\r");
  const rawLines = combined.split(/\r?\n/);
  let nextCarry = "";
  if (!hasTrailingNewline) {
    const trailing = rawLines.pop() ?? "";
    // If the trailing chunk is already complete valid JSON (e.g. file without final newline),
    // parse it immediately; otherwise keep it in carryLine until the writer finishes flushing.
    const trimmed = trailing.trim();
    if (trimmed.length > 0) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          rawLines.push(trimmed);
        } else {
          nextCarry = trailing;
        }
      } catch {
        nextCarry = trailing;
      }
    }
  }

  const records: Readonly<Record<string, unknown>>[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(Object.freeze(parsed as Record<string, unknown>));
      }
    } catch {
      // Skip malformed partial lines without throwing
    }
  }
  return Object.freeze({ records: Object.freeze(records), nextCarry });
}

/**
 * Incrementally reads newly appended JSONL records using byte offsets and mtimeMs.
 * - Unchanged `(mtimeMs, sizeBytes)` -> fast-path zero-read skip.
 * - Truncated/rotated file (`sizeBytes < cursor.byteOffset`) -> resets offset to 0 cleanly.
 * - Returns ONLY newly parsed delta records in `result.records`, while updating cached full list
 *   when `cursorStore` is an `IncrementalJsonlCursorStore`.
 */
export async function scanJsonlIncremental(
  host: LocalHostPort,
  filePath: string,
  cursorStore?: IncrementalCursorPort,
  options?: ScanJsonlIncrementalOptions,
): Promise<IncrementalJsonlResult> {
  const stat = options?.stat ?? (await host.stat(filePath));
  if (!stat || !stat.isFile) {
    cursorStore?.delete(filePath);
    return Object.freeze({
      changed: false,
      truncated: false,
      records: Object.freeze([]),
      bytesRead: 0,
      cursor: undefined,
    });
  }

  const previous = cursorStore?.get(filePath);
  if (
    previous
    && previous.mtimeMs === stat.mtimeMs
    && previous.sizeBytes === stat.sizeBytes
    && previous.byteOffset === stat.sizeBytes
  ) {
    return Object.freeze({
      changed: false,
      truncated: false,
      records: Object.freeze([]),
      bytesRead: 0,
      cursor: previous,
    });
  }

  const truncated =
    previous !== undefined
    && (stat.sizeBytes < previous.byteOffset
      || (stat.sizeBytes === previous.byteOffset && stat.mtimeMs !== previous.mtimeMs));
  let offset = truncated || !previous ? 0 : previous.byteOffset;
  let carry = truncated || !previous ? "" : previous.carryLine;
  let wasTruncated = truncated;
  let totalBytesRead = 0;
  let latestMtimeMs = stat.mtimeMs;
  let latestTotalSize = stat.sizeBytes;
  const allNewRecords: Readonly<Record<string, unknown>>[] = [];

  // Loop chunked reads until EOF (up to 64 chunks = 128MB cap) so >2MB JSONL files never stall mid-file (P2-14)
  const maxChunks = 64;
  for (let chunk = 0; chunk < maxChunks; chunk += 1) {
    const slice = await host.readSlice(filePath, offset);
    if (!slice) {
      if (chunk === 0) {
        return Object.freeze({
          changed: false,
          truncated: false,
          records: Object.freeze([]),
          bytesRead: 0,
          cursor: previous,
        });
      }
      break;
    }
    if (slice.truncated) {
      wasTruncated = true;
      carry = "";
      allNewRecords.length = 0;
    }
    const parsed = parseJsonLines(slice.text, carry);
    allNewRecords.push(...parsed.records);
    carry = parsed.nextCarry;
    totalBytesRead += slice.bytesRead;
    offset = slice.nextOffsetBytes;
    latestMtimeMs = slice.mtimeMs;
    latestTotalSize = slice.totalSizeBytes;

    if (slice.bytesRead === 0 || offset >= slice.totalSizeBytes) break;
  }

  const frozenRecords = Object.freeze(allNewRecords);
  const nextCursor: FileByteCursor = Object.freeze({
    path: filePath,
    byteOffset: offset,
    mtimeMs: latestMtimeMs,
    sizeBytes: latestTotalSize,
    carryLine: carry.length > 0 ? detachCarryString(carry) : "",
  });
  cursorStore?.set(nextCursor);

  if (options?.retainRawRecords !== false && cursorStore instanceof IncrementalJsonlCursorStore) {
    const existing = wasTruncated ? [] : [...cursorStore.cachedRecordsFor(filePath)];
    existing.push(...frozenRecords);
    cursorStore.setCachedRecords(filePath, existing);
  }

  return Object.freeze({
    changed: frozenRecords.length > 0 || wasTruncated,
    truncated: wasTruncated,
    records: frozenRecords,
    bytesRead: totalBytesRead,
    cursor: nextCursor,
  });
}

/**
 * Convenience helper: returns the full accumulated JSONL record list for `filePath`
 * while only reading newly appended bytes on repeat scans.
 */
export async function readAllJsonlRecordsIncremental(
  host: LocalHostPort,
  filePath: string,
  cursorStore?: IncrementalCursorPort,
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  if (cursorStore instanceof IncrementalJsonlCursorStore) {
    await scanJsonlIncremental(host, filePath, cursorStore);
    return cursorStore.cachedRecordsFor(filePath);
  }
  const text = await host.readText(filePath);
  if (!text) return Object.freeze([]);
  return parseJsonLines(text, "").records;
}
