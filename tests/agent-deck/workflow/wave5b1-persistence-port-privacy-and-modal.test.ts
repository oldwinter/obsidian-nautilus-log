import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import {
  ObsidianJournalTextPort,
  type VaultAdapterLike,
  type VaultFileLike,
} from "../../../src/adapters/obsidian-journal-port.ts";
import { AcpDispatcher } from "../../../src/agent-deck/dispatch/acp-dispatcher.ts";
import { composeDispatchContext } from "../../../src/agent-deck/dispatch/context-composer.ts";
import {
  materializePromptDraft,
  renderPromptDraftMarkdown,
} from "../../../src/agent-deck/dispatch/prompt-draft.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import {
  InMemoryPluginDataPort,
  PluginDataStore,
} from "../../../src/runtime/plugin-data.ts";
import { V2SettingsStore } from "../../../src/runtime/v2-settings.ts";
import {
  mountDispatchModalContent,
  type DispatchModalConfirmPayload,
} from "../../../src/ui/deck/dispatch-modal.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";
import { isPrivateNote } from "../../../src/workspace/privacy-filter.ts";

class FakeElement {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  value = "";
  type = "";
  placeholder = "";
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: FakeElement[] = [];
  readonly #classes = new Set<string>();
  readonly #listeners = new Map<string, Array<(event: unknown) => void>>();

  readonly classList = {
    add: (...names: string[]) => {
      for (const n of names) this.#classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) this.#classes.delete(n);
    },
  };

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const n of nodes) {
      if (typeof n !== "string") this.children.push(n);
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children.length = 0;
    this.append(...nodes);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  dispatch(type: string): void {
    for (const fn of this.#listeners.get(type) ?? []) {
      fn({ preventDefault() {}, stopPropagation() {} });
    }
  }

  findAll(predicate: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    if (predicate(this)) out.push(this);
    for (const child of this.children) child.findAll(predicate, out);
    return out;
  }
}

class FakeDocument {
  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
}

test("P0-2: V2SettingsStore persists via PluginDataStore.saveV2Settings across reload while preserving v1 backward compatibility", async () => {
  const port = new InMemoryPluginDataPort();
  const store1 = new PluginDataStore(port);
  await store1.load();
  // When v2 is absent on fresh/v1 data, PluginDataDocument omits `v2`
  assert.equal("v2" in store1.data, false);
  assert.equal(store1.snapshot.diagnostics.length, 0);

  const v2Store1 = new V2SettingsStore(store1.data.v2, async (next) => {
    await store1.saveV2Settings(next);
  });
  await v2Store1.update({
    passiveAutoLogEnabled: true,
    primaryAgents: ["codex", "antigravity"],
    dreamingEnabled: true,
    menuBarBridgeEnabled: true,
    recordVerbosity: "detailed",
    projectAttributionOverrides: { "/repo/x": "ProjectX" },
  });
  assert.equal(port.saveCount, 1);

  // Reload from the exact same data port as if Obsidian restarted
  const store2 = new PluginDataStore(port);
  await store2.load();
  assert.equal(store2.snapshot.diagnostics.length, 0);
  const v2Store2 = new V2SettingsStore(store2.data.v2);
  assert.equal(v2Store2.settings.passiveAutoLogEnabled, true);
  assert.deepEqual(v2Store2.settings.primaryAgents, ["codex", "antigravity"]);
  assert.equal(v2Store2.settings.dreamingEnabled, true);
  assert.equal(v2Store2.settings.menuBarBridgeEnabled, true);
  assert.equal(v2Store2.settings.recordVerbosity, "detailed");
  assert.equal(v2Store2.settings.projectAttributionOverrides?.["/repo/x"], "ProjectX");
});

test("P0-5: ObsidianJournalTextPort creates nested parent folders recursively, supports .base files, and fails closed on folder-file collision", async () => {
  class FakeTFile implements VaultFileLike {
    readonly path: string;
    readonly extension: string;
    constructor(filePath: string) {
      this.path = filePath;
      const dot = filePath.lastIndexOf(".");
      this.extension = dot >= 0 ? filePath.slice(dot + 1) : "";
    }
  }
  class FakeTFolder {
    readonly path: string;
    constructor(folderPath: string) {
      this.path = folderPath;
    }
  }

  const folders = new Set<string>();
  const files = new Map<string, { file: FakeTFile; content: string }>();

  const vault: VaultAdapterLike = {
    getAbstractFileByPath(targetPath: string) {
      if (files.has(targetPath)) return files.get(targetPath)!.file;
      if (folders.has(targetPath)) return new FakeTFolder(targetPath);
      return null;
    },
    async read(file: VaultFileLike) {
      const entry = files.get(file.path);
      if (!entry) throw new Error(`Missing file: ${file.path}`);
      return entry.content;
    },
    async process(file: VaultFileLike, fn: (data: string) => string) {
      const entry = files.get(file.path);
      if (!entry) throw new Error(`Missing file: ${file.path}`);
      entry.content = fn(entry.content);
      return entry.content;
    },
    async createFolder(folderPath: string) {
      const parentIdx = folderPath.lastIndexOf("/");
      if (parentIdx > 0) {
        const parent = folderPath.slice(0, parentIdx);
        if (!folders.has(parent)) throw new Error(`Parent folder missing: ${parent}`);
      }
      folders.add(folderPath);
      return new FakeTFolder(folderPath);
    },
    async create(filePath: string, data: string) {
      const parentIdx = filePath.lastIndexOf("/");
      if (parentIdx > 0) {
        const parent = filePath.slice(0, parentIdx);
        if (!folders.has(parent)) throw new Error(`Parent folder missing: ${parent}`);
      }
      const f = new FakeTFile(filePath);
      files.set(filePath, { file: f, content: data });
      return f;
    },
  };

  const port = new ObsidianJournalTextPort({
    vault,
    isFile: (entry): entry is VaultFileLike => entry instanceof FakeTFile,
    editorForPath: () => undefined,
  });

  // Deep nested markdown path creates parent chain cleanly
  const createdDraft = await port.create("Agent Deck/派发/2026-12-01-demo.md", "# Draft");
  assert.equal(createdDraft.ok, true);
  assert.ok(folders.has("Agent Deck"));
  assert.ok(folders.has("Agent Deck/派发"));
  assert.equal(await port.read("Agent Deck/派发/2026-12-01-demo.md"), "# Draft");

  // `.base` files are readable, creatable, and writable!
  const createdBase = await port.create("记忆/记忆.base", "views:\n  - type: table\n");
  assert.equal(createdBase.ok, true);
  assert.equal(await port.read("记忆/记忆.base"), "views:\n  - type: table\n");
  const updatedBase = await port.write(
    "记忆/记忆.base",
    "views:\n  - type: table\n",
    "views:\n  - type: cards\n",
  );
  assert.equal(updatedBase.ok, true);
  assert.equal(await port.read("记忆/记忆.base"), "views:\n  - type: cards\n");

  // Parent path colliding with existing file fails closed
  await port.create("conflict.md", "file content");
  const collision = await port.create("conflict.md/child.md", "should fail");
  assert.equal(collision.ok, false);
  if (!collision.ok) assert.equal(collision.code, "write-failed");
});

test("P0-7: DispatchModal edited textarea sets promptModified, persists back to draft, and sends edited prompt (while unedited modal honors disk draft)", async () => {
  const port = new MemoryJournalTextPort({
    "2026-12-01.md": "- TODO @claude 撰写测试 ^t-mod\n",
  });
  const queue = new BlockWriteQueue();
  const ctx = await composeDispatchContext("2026-12-01.md", port.snapshot("2026-12-01.md")!, 0, {
    vault: { readNoteByLink: async () => undefined },
  });
  const draft = await materializePromptDraft(queue, port, {
    context: ctx,
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    nowEpochMs: Date.UTC(2026, 11, 1, 9, 0),
  });

  const sentPrompts: string[] = [];
  const host = new MemoryHostPort();
  host.setSpawnHandler((_cmd, args) => {
    const pIdx = args.indexOf("-p");
    sentPrompts.push(pIdx >= 0 ? (args[pIdx + 1] ?? "") : args.join(" "));
    return { ok: true, exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  });
  const dispatcher = new AcpDispatcher({ host, queue, textPort: port });

  // Case 1: User edits textarea inside DispatchModal
  const fakeDoc = new FakeDocument();
  const root = fakeDoc.createElement("div");
  let confirmed: DispatchModalConfirmPayload | undefined;
  const modalHandle = mountDispatchModalContent(root as unknown as HTMLElement, {
    provider: "claude",
    context: ctx,
    initialPrompt: draft.content,
    draftPath: draft.draftPath,
    onConfirm: (payload) => {
      confirmed = payload;
    },
  });
  const textarea = root.findAll((n) => n.tagName === "TEXTAREA")[0]!;
  textarea.value = "USER EDITED IN MODAL";
  textarea.dispatch("input");
  root.findAll((n) => n.dataset.modalAction === "send")[0]!.dispatch("click");
  modalHandle.destroy();

  assert.ok(confirmed);
  assert.equal(confirmed.promptModified, true);
  assert.equal(confirmed.prompt, "USER EDITED IN MODAL");

  // Simulate main.ts persisting edited modal text + dispatching with preferRequestPrompt
  await queue.mutate(port, draft.draftPath, () =>
    Object.freeze({ ok: true as const, changed: true, markdown: confirmed!.prompt }),
  );
  await dispatcher.dispatch({
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    prompt: confirmed.prompt,
    draftPath: draft.draftPath,
    preferRequestPrompt: confirmed.promptModified,
    title: ctx.taskTitle,
  });
  assert.equal(port.snapshot(draft.draftPath), "USER EDITED IN MODAL");
  assert.equal(sentPrompts[0], "USER EDITED IN MODAL");

  // Case 2: External edit on disk while modal textarea was NOT modified
  await queue.mutate(port, draft.draftPath, () =>
    Object.freeze({ ok: true as const, changed: true, markdown: "EDITED ON DISK EXTERNALLY" }),
  );
  await dispatcher.dispatch({
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    prompt: draft.content,
    draftPath: draft.draftPath,
    preferRequestPrompt: false,
    title: ctx.taskTitle,
  });
  assert.equal(sentPrompts[1], "EDITED ON DISK EXTERNALLY");
  dispatcher.dispose();
});

test("P0-8, P1-2, P1-14 & QA P3: privacy globstar/YAML/unclosed-fence, redacted drafts, and context-layer exclusions, caching, and zero false positives", async () => {
  // P0-8: `**` globstar matches multi-segment paths cleanly
  assert.equal(isPrivateNote("private/2026/sub/secret.md", "plain text", ["private/**"]), true);
  assert.equal(isPrivateNote("a/b/secret/doc.md", "plain text", ["**/secret/*"]), true);
  assert.equal(isPrivateNote("public/readme.md", "plain text", ["private/**"]), false);

  // YAML frontmatter variants + `#private/subtag` + unclosed fence fail-closed
  assert.equal(isPrivateNote("a.md", "---\nprivate: true # keep secret\n---\nbody"), true);
  assert.equal(isPrivateNote("b.md", "---\ntags: [work, private]\n---\nbody"), true);
  assert.equal(isPrivateNote("c.md", "---\ntags:\n  - work\n  - private/finance\n---\nbody"), true);
  assert.equal(isPrivateNote("d.md", "Finance note #private/finance details"), true);
  assert.equal(
    isPrivateNote("e.md", "```ts\nconst x = 1;\n#private\n"),
    true,
    "Unclosed code fence must NOT hide #private tag",
  );
  assert.equal(
    isPrivateNote("f.md", "```ts\nconst x = '#private';\n```\nPublic note"),
    false,
    "Properly closed code fence may contain literal #private example",
  );

  // P1-2: Referenced notes & skills are secret-redacted before prompt draft rendering
  const secretCtx = await composeDispatchContext(
    "2026-12-01.md",
    "- TODO 排查部署 [[ProjectDoc]] [[技能/deploy]]",
    0,
    {
      vault: {
        readNoteByLink: async (link) => {
          if (link === "ProjectDoc") {
            return { path: "ProjectDoc.md", content: "Token is sk-live-secret1234567890123456" };
          }
          if (link === "技能/deploy") {
            return { path: "技能/deploy.md", content: 'DEPLOY_SECRET="my top secret key"' };
          }
          return undefined;
        },
      },
    },
  );
  const renderedDraft = renderPromptDraftMarkdown({
    context: secretCtx,
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
  });
  assert.doesNotMatch(renderedDraft, /sk-live-secret1234567890123456/);
  assert.doesNotMatch(renderedDraft, /my top secret key/);
  assert.match(renderedDraft, /\[REDACTED:API_KEY\]/);
  assert.match(renderedDraft, /\[REDACTED:ENV_SECRET\]/);

  // Context Layer: excludes Agent Deck/派发 & 长回复, strips AI markers, caches unchanged files across MCP calls, zero single-trigram false positive
  const tmpVault = mkdtempSync(path.join(os.tmpdir(), "spiral-ctx-5b1-"));
  try {
    mkdirSync(path.join(tmpVault, "Agent Deck", "派发"), { recursive: true });
    mkdirSync(path.join(tmpVault, "Agent Deck", "长回复"), { recursive: true });
    mkdirSync(path.join(tmpVault, "记忆"), { recursive: true });

    writeFileSync(
      path.join(tmpVault, "Agent Deck", "派发", "draft-1.md"),
      "# Draft SecretDispatchToken\nInternal prompt draft",
    );
    writeFileSync(
      path.join(tmpVault, "Agent Deck", "长回复", "reply-1.md"),
      "# Offloaded LongReplyToken\nLong AI transcript",
    );
    writeFileSync(
      path.join(tmpVault, "daily.md"),
      [
        "# Today",
        "- DOING CoreEngineArchitecture",
        "  - ❓ SecretQuestionToken",
        "  - ✍️ 答: SecretAnswerToken",
        "  - ⬆️ [[记忆/foo]]",
        "  - ① **任务**：t；**结论**：c",
      ].join("\n"),
    );
    writeFileSync(
      path.join(tmpVault, "unclosed-private.md"),
      "```\nunclosed fence\n#private\nSuperSecretUnclosedToken\n",
    );

    const mcpPayload = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_notes", arguments: { query: "SecretDispatchToken" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_notes", arguments: { query: "LongReplyToken" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_notes", arguments: { query: "SecretQuestionToken" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_notes", arguments: { query: "zzzzzz-nonexistent-query-9999" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "search_notes", arguments: { query: "CoreEngineArchitecture" } } }),
    ].join("\n") + "\n";

    const rawOut = execFileSync(
      process.execPath,
      ["scripts/context-layer-query.mjs", "--mcp", "--vault", tmpVault],
      { input: mcpPayload, encoding: "utf8" },
    );
    const responses = rawOut
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const rpc = JSON.parse(line) as { id: number; result: { content: Array<{ text: string }> } };
        return JSON.parse(rpc.result.content[0]!.text) as {
          results: Array<{ path: string; score: number }>;
          skippedPrivateCount: number;
          diskReads: number;
          cacheHits: number;
        };
      });

    assert.equal(responses.length, 5);
    assert.equal(responses[0]!.results.length, 0, "Agent Deck/派发 must be excluded from context layer");
    assert.equal(responses[0]!.skippedPrivateCount, 1, "Unclosed fence #private note must be skipped");
    assert.ok(responses[0]!.diskReads >= 2);

    assert.equal(responses[1]!.results.length, 0, "Agent Deck/长回复 must be excluded");
    assert.equal(responses[1]!.diskReads, 0, "Second MCP call on unchanged vault must hit corpus cache (P1-14)");
    assert.ok(responses[1]!.cacheHits >= 2);

    assert.equal(responses[2]!.results.length, 0, "❓ / ✍️ / ⬆️ child lines must be stripped");
    assert.equal(responses[3]!.results.length, 0, "Unrelated query must not return single-trigram false positives (QA P3)");
    assert.equal(responses[4]!.results.length, 1, "Legitimate query must hit cleanly");
    assert.equal(responses[4]!.results[0]!.path, "daily.md");
  } finally {
    rmSync(tmpVault, { recursive: true, force: true });
  }
});
