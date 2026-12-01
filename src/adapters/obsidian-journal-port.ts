import type { JournalPortWriteOutcome, JournalTextPort } from "../workspace/block-write-queue";

const SUPPORTED_TEXT_EXTENSIONS = new Set(["md", "base", "html", "json", "csv"]);

export interface VaultFileLike {
  readonly path: string;
  readonly extension: string;
}

export interface VaultAdapterLike {
  getAbstractFileByPath(path: string): unknown;
  read(file: VaultFileLike): Promise<string>;
  process(file: VaultFileLike, fn: (data: string) => string): Promise<string>;
  create(path: string, data: string): Promise<unknown>;
  createFolder(path: string): Promise<unknown>;
}

export interface JournalEditorPosition {
  line: number;
  ch: number;
}

export interface JournalEditorChange {
  from: JournalEditorPosition;
  to?: JournalEditorPosition;
  text: string;
}

export interface JournalEditorTransaction {
  changes?: JournalEditorChange[];
}

export interface JournalEditorLike {
  getValue(): string;
  transaction?(tx: JournalEditorTransaction, origin?: string): void;
  setValue?(value: string): void;
}

export interface ObsidianJournalPortDependencies {
  readonly vault: VaultAdapterLike;
  readonly isFile: (entry: unknown) => entry is VaultFileLike;
  readonly editorForPath: (path: string) => JournalEditorLike | undefined;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function editorPositionAtOffset(text: string, targetOffset: number): JournalEditorPosition {
  if (!Number.isSafeInteger(targetOffset) || targetOffset < 0 || targetOffset > text.length) {
    throw new RangeError("Editor edit offset is outside the source text");
  }
  let line = 0;
  let ch = 0;
  for (let index = 0; index < targetOffset; index += 1) {
    if (text[index] === "\r") {
      if (text[index + 1] === "\n" && index + 1 < targetOffset) index += 1;
      line += 1;
      ch = 0;
    } else if (text[index] === "\n") {
      line += 1;
      ch = 0;
    } else {
      ch += 1;
    }
  }
  return { line, ch };
}

export function computeMinimalTextDiff(
  before: string,
  after: string,
): Readonly<{ readonly fromOffset: number; readonly toOffset: number; readonly text: string }> | undefined {
  if (before === after) return undefined;
  const minLen = Math.min(before.length, after.length);
  let prefixLen = 0;
  while (prefixLen < minLen && before.charCodeAt(prefixLen) === after.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }
  while (
    prefixLen > 0
    && ((before[prefixLen - 1] === "\r" && (before[prefixLen] === "\n" || after[prefixLen] === "\n"))
      || isHighSurrogate(before.charCodeAt(prefixLen - 1)))
  ) {
    prefixLen -= 1;
  }

  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (
    beforeEnd > prefixLen
    && afterEnd > prefixLen
    && before.charCodeAt(beforeEnd - 1) === after.charCodeAt(afterEnd - 1)
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  while (
    beforeEnd < before.length
    && afterEnd < after.length
    && ((before[beforeEnd] === "\n"
      && ((beforeEnd > 0 && before[beforeEnd - 1] === "\r")
        || (afterEnd > 0 && after[afterEnd - 1] === "\r")))
      || isLowSurrogate(before.charCodeAt(beforeEnd)))
  ) {
    beforeEnd += 1;
    afterEnd += 1;
  }

  return Object.freeze({
    fromOffset: prefixLen,
    toOffset: beforeEnd,
    text: after.slice(prefixLen, afterEnd),
  });
}

function normalizeVaultPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function isSupportedTextFile(
  entry: unknown,
  isFile: (entry: unknown) => entry is VaultFileLike,
): entry is VaultFileLike {
  return isFile(entry) && SUPPORTED_TEXT_EXTENSIONS.has(entry.extension.toLowerCase());
}

/**
 * Ensures every parent directory segment of `filePath` exists inside the Obsidian vault.
 * Fails closed if an intermediate path segment already exists as a file.
 */
export async function ensureParentFoldersForPath(
  vault: Pick<VaultAdapterLike, "getAbstractFileByPath" | "createFolder">,
  isFile: (entry: unknown) => entry is VaultFileLike,
  filePath: string,
): Promise<void> {
  const normalized = normalizeVaultPath(filePath);
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 1) return;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const prefix = segments.slice(0, i + 1).join("/");
    const existing = vault.getAbstractFileByPath(prefix);
    if (existing) {
      if (isFile(existing)) {
        throw new Error(`Parent path conflicts with an existing file: ${prefix}`);
      }
      continue;
    }
    try {
      await vault.createFolder(prefix);
    } catch (error) {
      const recheck = vault.getAbstractFileByPath(prefix);
      if (recheck && !isFile(recheck)) continue;
      throw error;
    }
  }
}

/**
 * Obsidian-backed `JournalTextPort` supporting both `.md` and `.base` vault text files
 * and recursively ensuring parent folders before `vault.create()`.
 */
export class ObsidianJournalTextPort implements JournalTextPort {
  readonly #deps: ObsidianJournalPortDependencies;

  constructor(deps: ObsidianJournalPortDependencies) {
    this.#deps = deps;
  }

  async read(path: string): Promise<string | undefined> {
    const normalized = normalizeVaultPath(path);
    const editor = this.#deps.editorForPath(normalized) ?? this.#deps.editorForPath(path);
    if (editor) return editor.getValue();
    const entry = this.#deps.vault.getAbstractFileByPath(normalized);
    if (!isSupportedTextFile(entry, this.#deps.isFile)) return undefined;
    return this.#deps.vault.read(entry);
  }

  async write(
    path: string,
    expectedBefore: string,
    nextContent: string,
  ): Promise<JournalPortWriteOutcome> {
    const normalized = normalizeVaultPath(path);
    const editor = this.#deps.editorForPath(normalized) ?? this.#deps.editorForPath(path);
    if (editor) {
      if (editor.getValue() !== expectedBefore) {
        return Object.freeze({ ok: false, code: "source-changed" });
      }
      if (nextContent === expectedBefore) {
        return Object.freeze({ ok: true });
      }
      if (editor.transaction) {
        try {
          const diff = computeMinimalTextDiff(expectedBefore, nextContent);
          if (diff) {
            editor.transaction(
              {
                changes: [
                  {
                    from: editorPositionAtOffset(expectedBefore, diff.fromOffset),
                    to: editorPositionAtOffset(expectedBefore, diff.toOffset),
                    text: diff.text,
                  },
                ],
              },
              "spiral-day",
            );
          }
          return Object.freeze({ ok: true });
        } catch (error) {
          return Object.freeze({
            ok: false,
            code: "write-failed",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (editor.setValue) {
        editor.setValue(nextContent);
        return Object.freeze({ ok: true });
      }
      return Object.freeze({ ok: false, code: "source-changed" });
    }
    const entry = this.#deps.vault.getAbstractFileByPath(normalized);
    if (!isSupportedTextFile(entry, this.#deps.isFile)) {
      return Object.freeze({ ok: false, code: "file-missing" });
    }
    let conflicted = false;
    try {
      await this.#deps.vault.process(entry, (live) => {
        if (live !== expectedBefore) {
          conflicted = true;
          return live;
        }
        return nextContent;
      });
    } catch (error) {
      return Object.freeze({
        ok: false,
        code: "write-failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    if (conflicted) return Object.freeze({ ok: false, code: "source-changed" });
    return Object.freeze({ ok: true });
  }

  async create(path: string, content: string): Promise<JournalPortWriteOutcome> {
    const normalized = normalizeVaultPath(path);
    if (!normalized) {
      return Object.freeze({ ok: false, code: "write-failed", detail: "Target path is empty" });
    }
    if (this.#deps.vault.getAbstractFileByPath(normalized)) {
      return Object.freeze({ ok: false, code: "source-changed" });
    }
    try {
      await ensureParentFoldersForPath(this.#deps.vault, this.#deps.isFile, normalized);
      await this.#deps.vault.create(normalized, content);
      return Object.freeze({ ok: true });
    } catch (error) {
      return Object.freeze({
        ok: false,
        code: "write-failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
