import { parseTerminalBlockId } from "../core/grammar-v2";
import { isFenceClose, matchFenceOpen } from "../core/text-lines";

export interface BlockAnchor {
  readonly blockId?: string;
  readonly lineNumber?: number;
  readonly expectedLineText?: string;
}

export type AnchorLocateCode =
  | "anchor-missing"
  | "duplicate-block-id"
  | "line-out-of-range"
  | "source-changed";

export type AnchorLocateResult =
  | Readonly<{
      readonly ok: true;
      readonly lineNumber: number;
      readonly relocated: boolean;
    }>
  | Readonly<{
      readonly ok: false;
      readonly code: AnchorLocateCode;
    }>;

export type JournalPortWriteCode = "file-missing" | "source-changed" | "write-failed";

export type JournalPortWriteOutcome =
  | Readonly<{ readonly ok: true }>
  | Readonly<{ readonly ok: false; readonly code: JournalPortWriteCode; readonly detail?: string }>;

export interface JournalTextPort {
  read(path: string): Promise<string | undefined>;
  write(path: string, expectedBefore: string, nextContent: string): Promise<JournalPortWriteOutcome>;
  create?(path: string, content: string): Promise<JournalPortWriteOutcome>;
}

export type BlockMutationTransformResult<TMeta = undefined> =
  | Readonly<{
      readonly ok: true;
      readonly changed: boolean;
      readonly markdown: string;
      readonly meta?: TMeta;
    }>
  | Readonly<{
      readonly ok: false;
      readonly code: AnchorLocateCode | "invalid-target";
    }>;

export type BlockWriteOutcome<TMeta = undefined> =
  | Readonly<{
      readonly ok: true;
      readonly changed: boolean;
      readonly contentHash: string;
      readonly meta?: TMeta;
    }>
  | Readonly<{
      readonly ok: false;
      readonly code: AnchorLocateCode | JournalPortWriteCode | "invalid-target";
      readonly detail?: string;
    }>;

/**
 * Deterministic pure-JS 64-bit FNV-1a hex digest (two independent 32-bit lanes).
 * Used for optimistic concurrency checks without requiring Node `crypto`.
 */
export function computeContentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * Locates a target line inside `markdown` using `^block-id` priority with fail-closed conflict checks.
 * - Duplicate `^block-id` outside code fences always fails closed (`duplicate-block-id`).
 * - Missing `^block-id` fails closed (`anchor-missing`) rather than guessing a drifted line.
 * - Line-number fallback verifies `expectedLineText` when provided (`source-changed` on mismatch).
 */
export function locateAnchoredLine(markdown: string, anchor: BlockAnchor): AnchorLocateResult {
  const lines = markdown.split(/\r?\n/);

  if (anchor.blockId !== undefined && anchor.blockId.trim() !== "") {
    const targetId = anchor.blockId.trim();
    const matches: number[] = [];
    let openFence: { char: "`" | "~"; length: number } | undefined;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (openFence) {
        if (isFenceClose(line, openFence.char, openFence.length)) {
          openFence = undefined;
        }
        continue;
      }
      const fenceOpen = matchFenceOpen(line);
      if (fenceOpen) {
        openFence = { char: fenceOpen.char, length: fenceOpen.length };
        continue;
      }
      const { blockId } = parseTerminalBlockId(line);
      if (blockId === targetId) matches.push(i);
    }
    if (matches.length > 1) {
      return Object.freeze({ ok: false, code: "duplicate-block-id" });
    }
    if (matches.length === 0) {
      return Object.freeze({ ok: false, code: "anchor-missing" });
    }
    const found = matches[0]!;
    return Object.freeze({
      ok: true,
      lineNumber: found,
      relocated: anchor.lineNumber !== undefined && anchor.lineNumber !== found,
    });
  }

  if (anchor.lineNumber !== undefined) {
    if (!Number.isInteger(anchor.lineNumber) || anchor.lineNumber < 0 || anchor.lineNumber >= lines.length) {
      return Object.freeze({ ok: false, code: "line-out-of-range" });
    }
    if (anchor.expectedLineText !== undefined && lines[anchor.lineNumber] !== anchor.expectedLineText) {
      return Object.freeze({ ok: false, code: "source-changed" });
    }
    return Object.freeze({
      ok: true,
      lineNumber: anchor.lineNumber,
      relocated: false,
    });
  }

  return Object.freeze({ ok: false, code: "anchor-missing" });
}

export function normalizeQueuePath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * Per-file FIFO atomic write queue.
 * Guarantees concurrent operations targeting the same Markdown note execute strictly sequentially,
 * always re-reading the live file and verifying content hashes before writing.
 */
export class BlockWriteQueue {
  readonly #tails = new Map<string, Promise<unknown>>();

  get pendingPaths(): number {
    return this.#tails.size;
  }

  enqueue<T>(path: string, operation: () => Promise<T>): Promise<T> {
    const lockKey = normalizeQueuePath(path);
    const previous = this.#tails.get(lockKey) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const cleanup = run.then(
      () => {
        if (this.#tails.get(lockKey) === cleanup) this.#tails.delete(lockKey);
      },
      () => {
        if (this.#tails.get(lockKey) === cleanup) this.#tails.delete(lockKey);
      },
    );
    this.#tails.set(lockKey, cleanup);
    return run;
  }

  mutate<TMeta = undefined>(
    port: JournalTextPort,
    path: string,
    transform: (current: string) => BlockMutationTransformResult<TMeta>,
    options?: Readonly<{ readonly expectedHash?: string }>,
  ): Promise<BlockWriteOutcome<TMeta>> {
    return this.enqueue(path, async () => {
      const current = await port.read(path);
      if (current === undefined) {
        return Object.freeze({ ok: false, code: "file-missing" as const });
      }
      const currentHash = computeContentHash(current);
      if (options?.expectedHash !== undefined && options.expectedHash !== currentHash) {
        return Object.freeze({ ok: false, code: "source-changed" as const });
      }
      const transformed = transform(current);
      if (!transformed.ok) {
        return Object.freeze({ ok: false, code: transformed.code });
      }
      if (!transformed.changed || transformed.markdown === current) {
        return Object.freeze({
          ok: true,
          changed: false,
          contentHash: currentHash,
          ...(transformed.meta !== undefined ? { meta: transformed.meta } : {}),
        });
      }
      const writeResult = await port.write(path, current, transformed.markdown);
      if (!writeResult.ok) {
        return Object.freeze({
          ok: false,
          code: writeResult.code,
          ...(writeResult.detail !== undefined ? { detail: writeResult.detail } : {}),
        });
      }
      return Object.freeze({
        ok: true,
        changed: true,
        contentHash: computeContentHash(transformed.markdown),
        ...(transformed.meta !== undefined ? { meta: transformed.meta } : {}),
      });
    });
  }
}

/**
 * Pure in-memory compare-and-swap JournalTextPort for headless unit/integration tests.
 */
export class MemoryJournalTextPort implements JournalTextPort {
  readonly #files = new Map<string, string>();
  writeCount = 0;

  constructor(initialFiles: Readonly<Record<string, string>> = {}) {
    for (const [path, content] of Object.entries(initialFiles)) {
      this.#files.set(path, content);
    }
  }

  snapshot(path: string): string | undefined {
    return this.#files.get(path);
  }

  setExternal(path: string, content: string): void {
    this.#files.set(path, content);
  }

  async read(path: string): Promise<string | undefined> {
    return this.#files.get(path);
  }

  async write(
    path: string,
    expectedBefore: string,
    nextContent: string,
  ): Promise<JournalPortWriteOutcome> {
    const live = this.#files.get(path);
    if (live === undefined) return Object.freeze({ ok: false, code: "file-missing" });
    if (live !== expectedBefore) return Object.freeze({ ok: false, code: "source-changed" });
    this.#files.set(path, nextContent);
    this.writeCount += 1;
    return Object.freeze({ ok: true });
  }

  async create(path: string, content: string): Promise<JournalPortWriteOutcome> {
    if (this.#files.has(path)) {
      return Object.freeze({ ok: false, code: "source-changed", detail: "File already exists" });
    }
    this.#files.set(path, content);
    this.writeCount += 1;
    return Object.freeze({ ok: true });
  }
}
