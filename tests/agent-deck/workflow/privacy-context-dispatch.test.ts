import assert from "node:assert/strict";
import test from "node:test";

import {
  AcpDispatcher,
  buildAgentCliInvocation,
} from "../../../src/agent-deck/dispatch/acp-dispatcher.ts";
import {
  composeDispatchContext,
  MAX_INJECTED_MEMORIES,
  type VaultNoteLookupPort,
} from "../../../src/agent-deck/dispatch/context-composer.ts";
import { materializePromptDraft } from "../../../src/agent-deck/dispatch/prompt-draft.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import {
  mountDispatchModalContent,
  type DispatchModalConfirmPayload,
} from "../../../src/ui/deck/dispatch-modal.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";
import {
  filterContextNotesForPrivacy,
  isPrivateNote,
  stripAiAutoLogSubtrees,
} from "../../../src/workspace/privacy-filter.ts";

class FakeDomNode {
  readonly tagName: string;
  readonly children: FakeDomNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly classList = {
    classes: new Set<string>(),
    add: (...names: string[]) => names.forEach((n) => this.classList.classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => this.classList.classes.delete(n)),
  };
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  type = "";
  value = "";
  placeholder = "";

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  append(...nodes: FakeDomNode[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: FakeDomNode[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload);
  }

  findAll(predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
    const out: FakeDomNode[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.children) out.push(...child.findAll(predicate));
    return out;
  }
}

class FakeDocument {
  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(tag, this);
  }
}

test("Privacy filter blocks frontmatter private: true, #private tags (outside code fences), globs, and strips AI subtrees", () => {
  assert.equal(isPrivateNote("Secret.md", "---\nprivate: true\n---\nHello"), true);
  assert.equal(isPrivateNote("Diary.md", "Personal thoughts #private here"), true);
  assert.equal(
    isPrivateNote("Docs.md", "```md\n#private inside fence\n```\nPublic doc"),
    false,
  );
  assert.equal(isPrivateNote("Private/keys.md", "Normal text", ["Private/**"]), true);

  const stripped = stripAiAutoLogSubtrees([
    "- DOING Feature A",
    "  - User note to keep",
    "  - 🔗 [Claude: s1](agent-deck://session/claude/s1)",
    "  - ① **任务**：t1；**结论**：c1",
    "    - nested detail",
    "  - Another user note",
  ].join("\n"));
  assert.match(stripped, /User note to keep/);
  assert.match(stripped, /Another user note/);
  assert.doesNotMatch(stripped, /agent-deck:\/\//);
  assert.doesNotMatch(stripped, /nested detail/);

  const filtered = filterContextNotesForPrivacy([
    { path: "Public.md", content: "Clean context" },
    { path: "Vault/Secret.md", content: "---\nprivate: true\n---\nTop secret" },
    { path: "Diary.md", content: "Contains #private tag" },
  ]);
  assert.equal(filtered.allowedNotes.length, 1);
  assert.equal(filtered.skippedPrivateCount, 2);
  assert.deepEqual(filtered.skippedPaths, ["Vault/Secret.md", "Diary.md"]);
});

test("composeDispatchContext auto-detects project cwd, mounts skills, injects <= 5 valid memories, skips private notes, and adds inline progress hint", async () => {
  const vaultNotes: Record<string, string> = {
    "SpiralDay.md": "---\ncwd: /Users/dev/spiral-day\n---\nCore Obsidian plugin project.",
    "SecretNote.md": "---\nprivate: true\n---\nDO NOT LEAK THIS SECRET",
    "技能/代码审查.md": "# 代码审查清单\n检查空指针与边界。",
    "记忆/m1.md": "---\nstate: valid\nproject: SpiralDay\ndate: 2026-11-01\n---\n总是走 BlockWriteQueue。",
    "记忆/m2.md": "---\nstate: valid\nproject: SpiralDay\ndate: 2026-11-02\n---\n零网络请求约束。",
    "记忆/m3.md": "---\nstate: valid\nproject: SpiralDay\ndate: 2026-11-03\n---\n保持 v1 语法向后兼容。",
    "记忆/m4.md": "---\nstate: valid\nproject: SpiralDay\ndate: 2026-11-04\n---\n测试必须零泄漏。",
    "记忆/m5.md": "---\nstate: valid\nproject: SpiralDay\ndate: 2026-11-05\n---\nCM6 扩展不在阅读模式改写源文本。",
    "记忆/m6.md": "---\nstate: valid\nproject: SpiralDay\ndate: 2026-11-06\n---\n第六条记忆超出上限。",
    "记忆/m-draft.md": "---\nstate: pending\nproject: SpiralDay\n---\n未审核草稿记忆不应注入。",
    "记忆/m-private.md": "---\nstate: valid\nprivate: true\nproject: SpiralDay\n---\n隐私记忆绝不注入。",
  };

  const vault: VaultNoteLookupPort = {
    async readNoteByLink(link) {
      const key = link.endsWith(".md") ? link : `${link}.md`;
      const content = vaultNotes[key];
      return content ? { path: key, content } : undefined;
    },
    async listNotesInFolder(folder) {
      const prefix = `${folder}/`;
      return Object.entries(vaultNotes)
        .filter(([p]) => p.startsWith(prefix))
        .map(([path, content]) => ({ path, content }));
    },
  };

  const dailyMd = [
    "- DOING [#A] [[SpiralDay]] 迭代工作流 ^root-1",
    "  - TODO 1/3 @claude 实现派发器 [[SecretNote]] [[技能/代码审查]] ^child-1",
    "    - 需要支持草稿文件编辑后优先发送",
  ].join("\n");

  const ctx = await composeDispatchContext("2026-12-01.md", dailyMd, 1, { vault });
  assert.equal(ctx.projectName, "SpiralDay");
  assert.equal(ctx.resolvedCwd, "/Users/dev/spiral-day");
  assert.deepEqual(ctx.parentBreadcrumbs, ["SpiralDay 迭代工作流"]);
  assert.equal(ctx.mountedSkills.length, 1);
  assert.equal(ctx.mountedSkills[0]!.title, "代码审查");
  assert.equal(ctx.injectedMemories.length, MAX_INJECTED_MEMORIES);
  assert.ok(ctx.injectedMemories.every((m) => m.path !== "记忆/m-draft.md" && m.path !== "记忆/m-private.md"));
  assert.equal(ctx.skippedPrivateCount, 1);
  assert.deepEqual(ctx.skippedPrivatePaths, ["SecretNote.md"]);
  assert.ok(ctx.referencedNotes.every((r) => !r.excerpt.includes("DO NOT LEAK")));
  assert.ok(ctx.inlineProgressHint);
  assert.match(ctx.inlineProgressHint, /1\/3/);
});

test("Prompt draft materialization, AcpDispatcher (honors edited draft, guardrails, cancel/retry, SSH ACP), and DispatchModal", async () => {
  const dailyMd = "- TODO [#A] @claude 完成分发器集成 ^disp-1\n";
  const port = new MemoryJournalTextPort({ "2026-12-01.md": dailyMd });
  const queue = new BlockWriteQueue();

  const ctx = await composeDispatchContext("2026-12-01.md", dailyMd, 0, {
    vault: { async readNoteByLink() { return undefined; } },
    recentProjectPaths: ["/repo/spiral"],
  });
  const draft = await materializePromptDraft(queue, port, {
    context: ctx,
    provider: "claude",
    model: "opus-5-5",
    permissionMode: "plan",
    destination: "background",
    nowEpochMs: Date.UTC(2026, 11, 1, 9, 0),
  });
  assert.equal(draft.written, true);
  assert.ok(draft.draftPath.startsWith("Agent Deck/派发/"));

  // User edits the draft note directly -> dispatcher MUST honor edited draft!
  port.setExternal(draft.draftPath, "USER EDITED FINAL PROMPT CONTENT");

  const host = new MemoryHostPort();
  const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  host.setSpawnHandler((command, args) => {
    spawnCalls.push({ command, args });
    return {
      ok: true,
      exitCode: 0,
      stdout: `echo:${args.join("|")}`,
      stderr: "",
      timedOut: false,
    };
  });

  // Guardrail blocking check first
  const blockedDispatcher = new AcpDispatcher({
    host,
    queue,
    textPort: port,
    guardrails: {
      evaluateDispatch: () => ({ allowed: false, reason: "Path outside allowlist" }),
    },
  });
  const blocked = await blockedDispatcher.dispatch({
    provider: "claude",
    permissionMode: "auto",
    destination: "background",
    prompt: "Original",
    draftPath: draft.draftPath,
    title: "完成分发器集成",
    sourcePath: "2026-12-01.md",
    sourceAnchor: { blockId: "disp-1" },
  });
  assert.equal(blocked.ok, false);
  assert.equal(!blocked.ok && blocked.code, "guardrail-blocked");
  assert.equal(spawnCalls.length, 0);

  // Allowed dispatch
  const dispatcher = new AcpDispatcher({ host, queue, textPort: port });
  const okRes = await dispatcher.dispatch({
    provider: "claude",
    model: "opus-5-5",
    permissionMode: "plan",
    destination: "background",
    prompt: "Original fallback prompt",
    draftPath: draft.draftPath,
    cwd: "/repo/spiral",
    title: "完成分发器集成",
    sourcePath: "2026-12-01.md",
    sourceAnchor: { blockId: "disp-1" },
  });
  assert.equal(okRes.ok, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0]!.command, "claude");
  assert.ok(spawnCalls[0]!.args.includes("USER EDITED FINAL PROMPT CONTENT"));
  // Source task transitioned to DELEGATED + 🔗 link written via BlockWriteQueue
  const afterDaily = port.snapshot("2026-12-01.md")!;
  assert.match(afterDaily, /^- DELEGATED \[#A\] @claude 完成分发器集成 \^disp-1$/m);
  assert.match(afterDaily, /^  - 🔗 \[claude: 完成分发器集成\]\(agent-deck:\/\/session\/claude\/disp-/m);

  // Retry works cleanly
  const retried = await dispatcher.retry(okRes.ok ? okRes.job.jobId : "");
  assert.equal(retried.ok, true);
  assert.equal(spawnCalls.length, 2);

  // SSH custom ACP argv builder uses shell-free argv
  const sshSpec = buildAgentCliInvocation({
    provider: "acp:kiro",
    permissionMode: "accept-edits",
    destination: "background",
    prompt: "Run audit; rm -rf /",
    title: "Audit",
    customAcp: {
      id: "acp:kiro",
      displayName: "Kiro SSH",
      command: "kiro-cli",
      args: ["--non-interactive"],
      sshHost: "dev@builder",
      enabled: true,
    },
  });
  assert.equal(sshSpec.command, "ssh");
  assert.deepEqual(sshSpec.args.slice(0, 4), ["-o", "BatchMode=yes", "--", "dev@builder"]);
  assert.equal(
    sshSpec.args[4],
    "'kiro-cli' '--non-interactive' '--mode' 'accept-edits' '--prompt' 'Run audit; rm -rf /'",
  );

  // DispatchModal UI renders destination, 4 work modes, draft banner, privacy banner, and submits choices
  const fakeDoc = new FakeDocument();
  const root = fakeDoc.createElement("div");
  let confirmed: DispatchModalConfirmPayload | undefined;
  const modalHandle = mountDispatchModalContent(root as unknown as HTMLElement, {
    provider: "codex",
    context: { ...ctx, skippedPrivateCount: 2 },
    initialPrompt: "Initial prompt",
    draftPath: draft.draftPath,
    recentFolders: ["/repo/spiral", "/repo/other"],
    onConfirm: (payload) => {
      confirmed = payload;
    },
  });
  assert.equal(root.findAll((n) => n.dataset.bannerKind === "draft").length, 1);
  assert.equal(root.findAll((n) => n.dataset.bannerKind === "privacy").length, 1);
  assert.equal(root.findAll((n) => n.dataset.permissionMode !== undefined).length, 4);
  root.findAll((n) => n.dataset.permissionMode === "accept-edits")[0]!.dispatch("click");
  root.findAll((n) => n.dataset.destination === "terminal")[0]!.dispatch("click");
  root.findAll((n) => n.dataset.modalAction === "send")[0]!.dispatch("click");
  assert.ok(confirmed);
  assert.equal(confirmed.permissionMode, "accept-edits");
  assert.equal(confirmed.destination, "terminal");
  modalHandle.destroy();
  dispatcher.dispose();
});
