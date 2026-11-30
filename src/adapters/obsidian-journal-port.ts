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

export interface ObsidianJournalPortDependencies {
  readonly vault: VaultAdapterLike;
  readonly isFile: (entry: unknown) => entry is VaultFileLike;
  readonly editorForPath: (path: string) => { getValue(): string; setValue?(value: string): void } | undefined;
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
    if (editor?.setValue) {
      if (editor.getValue() !== expectedBefore) {
        return Object.freeze({ ok: false, code: "source-changed" });
      }
      editor.setValue(nextContent);
      return Object.freeze({ ok: true });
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
