import type { LocalHostPort } from "../host/host-port";
import type { FileByteCursor, IncrementalCursorPort } from "./collector-types";

export interface IncrementalJsonlResult {
  readonly changed: boolean;
  readonly truncated: boolean;
  readonly records: readonly Readonly<Record<string, unknown>>[];
  readonly bytesRead: number;
  readonly cursor: FileByteCursor | undefined;
}

/**
 * In-memory byte-offset + mtimeMs cursor store for sub-80ms incremental JSONL scans.
 * Also retains parsed records per file so incremental rescans append cleanly without re-reading history.
 */
export class IncrementalJsonlCursorStore implements IncrementalCursorPort {
  readonly #cursors = new Map<string, FileByteCursor>();
  readonly #cachedRecords = new Map<string, Readonly<Record<string, unknown>>[]>();

  get(path: string): FileByteCursor | undefined {
    return this.#cursors.get(path);
  }

  set(cursor: FileByteCursor): void {
    this.#cursors.set(cursor.path, Object.freeze({ ...cursor }));
  }

  delete(path: string): void {
    this.#cursors.delete(path);
    this.#cachedRecords.delete(path);
  }

  clear(): void {
    this.#cursors.clear();
    this.#cachedRecords.clear();
  }

  cachedRecordsFor(path: string): readonly Readonly<Record<string, unknown>>[] {
    return this.#cachedRecords.get(path) ?? Object.freeze([]);
  }

  setCachedRecords(path: string, records: Readonly<Record<string, unknown>>[]): void {
    this.#cachedRecords.set(path, records);
  }

  get size(): number {
    return this.#cursors.size;
  }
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
): Promise<IncrementalJsonlResult> {
  const stat = await host.stat(filePath);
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

  const truncated = previous !== undefined && stat.sizeBytes < previous.byteOffset;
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
    carryLine: carry,
  });
  cursorStore?.set(nextCursor);

  if (cursorStore instanceof IncrementalJsonlCursorStore) {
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
