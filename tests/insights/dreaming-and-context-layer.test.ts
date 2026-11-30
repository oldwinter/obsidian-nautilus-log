import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildExternalAgentConfigSnippets } from "../../src/adapters/settings.ts";
import {
  createDreamingMemoryLookup,
  distillMemoriesFromNotes,
  MAX_DREAMING_INJECTED_MEMORIES,
  runMemoryHealthCheck,
} from "../../src/core/dreaming-engine.ts";
import type { MemoryEntry } from "../../src/core/v2-types.ts";
import {
  mountMemoryHealthModalContent,
  mountMemoryReviewModalContent,
} from "../../src/ui/dreaming/memory-review-modal.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../src/workspace/block-write-queue.ts";
import {
  applyMemoryReviewDecision,
  DEFAULT_MEMORY_BASE_FILENAME,
  ensureMemoryBaseFile,
  parseMemoryNoteMarkdown,
  renderMemoryBaseYaml,
  saveMemoryNote,
} from "../../src/workspace/memory-store.ts";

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

test("Dreaming 2.0 distills confirmed rounds & Q&A, blocks private notes, suppresses rejected fingerprints, writes 记忆.base & idempotent ⬆️ backlinks", async () => {
  const dailyMd = [
    "- DONE [#A] [[SpiralDay]] 修复增量游标偏移 ^task-cur1",
    "  - ① **任务**：排查 CRLF 偏移；**结论**：使用 UTF-8 字节长度计算避免中文漂移 📌",
    "- DOING [[SpiralDay]] 导出格式确认 ^task-qa1",
    "  - ❓ 导出报告优先 PDF 还是 HTML？",
    "    - ✍️ 答: 优先导出 PDF 并保留打印样式",
  ].join("\n");
  const privateMd = "---\nprivate: true\n---\n- DONE [#A] 银行密码记录 ^priv-1\n";

  const firstPass = distillMemoriesFromNotes([
    { path: "日记/2026_12_01.md", date: "2026-12-01", content: dailyMd },
    { path: "日记/secret.md", date: "2026-12-01", content: privateMd },
  ]);

  assert.equal(firstPass.skippedPrivateNotes, 1);
  assert.equal(firstPass.candidates.length, 2);
  assert.ok(firstPass.candidates.every((c) => c.state === "待审阅"));
  assert.ok(firstPass.candidates.every((c) => !c.body.includes("银行密码")));

  const port = new MemoryJournalTextPort({
    "日记/2026_12_01.md": dailyMd,
  });
  const queue = new BlockWriteQueue();

  for (const c of firstPass.candidates) {
    assert.equal(await saveMemoryNote(queue, port, c), true);
  }
  assert.equal(await ensureMemoryBaseFile(queue, port, "记忆"), true);

  const baseYaml = port.snapshot(DEFAULT_MEMORY_BASE_FILENAME)!;
  assert.match(baseYaml, /name: 全部记忆/);
  assert.match(baseYaml, /name: 待审阅/);
  assert.match(baseYaml, /name: 有效记忆/);
  assert.match(baseYaml, /- title\n\s+- type\n\s+- state\n\s+- date/);
  assert.equal(baseYaml, renderMemoryBaseYaml("记忆"));

  // Approve candidate #0 -> writes state: 有效 + idempotent backlink `⬆️ [[记忆/...]]`
  const approveRes = await applyMemoryReviewDecision(queue, port, firstPass.candidates[0]!, "有效");
  assert.equal(approveRes.noteSaved, true);
  assert.equal(approveRes.backlinkOutcome?.ok, true);
  assert.equal(approveRes.backlinkOutcome?.ok && approveRes.backlinkOutcome.changed, true);

  // Re-approving same memory is strictly idempotent (zero duplicate backlink!)
  const approveAgain = await applyMemoryReviewDecision(queue, port, firstPass.candidates[0]!, "有效");
  assert.equal(approveAgain.backlinkOutcome?.ok && approveAgain.backlinkOutcome.changed, false);
  const updatedDaily = port.snapshot("日记/2026_12_01.md")!;
  const backlinkMatches = updatedDaily.match(/⬆️ \[\[记忆\//g) ?? [];
  assert.equal(backlinkMatches.length, 1);

  // Reject candidate #1 -> must be suppressed permanently on future Dreaming runs!
  const rejectRes = await applyMemoryReviewDecision(queue, port, firstPass.candidates[1]!, "拒绝");
  assert.equal(rejectRes.updated.state, "拒绝");

  const parsedApproved = parseMemoryNoteMarkdown(
    approveRes.updated.path,
    port.snapshot(approveRes.updated.path)!,
  )!;
  const parsedRejected = parseMemoryNoteMarkdown(
    rejectRes.updated.path,
    port.snapshot(rejectRes.updated.path)!,
  )!;
  assert.equal(parsedApproved.state, "有效");
  assert.equal(parsedRejected.state, "拒绝");

  const secondPass = distillMemoriesFromNotes(
    [{ path: "日记/2026_12_01.md", date: "2026-12-01", content: dailyMd }],
    { existingMemories: [parsedApproved, parsedRejected] },
  );
  assert.equal(secondPass.candidates.length, 0);
  assert.equal(secondPass.skippedRejectedCount, 1);
  assert.equal(secondPass.skippedDuplicateCount, 1);
});

test("Dreaming MemoryLookupPort ranks Top 5 valid memories, Health Check flags issues, and Review/Health modals interact cleanly", async () => {
  const memories: MemoryEntry[] = Array.from({ length: 7 }, (_, i) => ({
    slug: `mem-${i + 1}`,
    path: `记忆/mem-${i + 1}.md`,
    title: `SpiralDay 游标经验 #${i + 1}`,
    type: "项目经验",
    state: i < 6 ? "有效" : "待审阅",
    date: `2026-11-0${i + 1}`,
    project: "SpiralDay",
    sourceLink: i === 0 ? "[[日记/missing-note#^x1]]" : "[[日记/2026_12_01#^ok]]",
    body: `使用 UTF-8 字节偏移处理增量游标第 ${i + 1} 条经验`,
    fingerprint: i === 1 ? "dup-fp-001" : i === 2 ? "dup-fp-001" : `fp-${i + 1}`,
  }));

  const lookup = createDreamingMemoryLookup(() => memories);
  const top = await lookup.findRelevantMemories("增量游标 UTF-8", "SpiralDay", 10);
  assert.equal(top.length, MAX_DREAMING_INJECTED_MEMORIES);
  assert.ok(top.every((m) => m.state === "有效"));

  const health = runMemoryHealthCheck(memories, new Set(["日记/2026_12_01.md"]));
  assert.equal(health.validCount, 6);
  assert.equal(health.pendingCount, 1);
  assert.ok(health.issues.some((i) => i.kind === "missing-source"));
  assert.ok(health.issues.some((i) => i.kind === "pending-review"));
  assert.ok(health.issues.some((i) => i.kind === "duplicate"));

  // Review modal & Health modal DOM behavior
  const fakeDoc = new FakeDocument();
  const revRoot = fakeDoc.createElement("div");
  const decisions: Array<{ slug: string; decision: string }> = [];
  const revHandle = mountMemoryReviewModalContent(revRoot as unknown as HTMLElement, {
    items: [memories[6]!],
    locale: "zh-CN",
    onDecision: (entry, decision) => {
      decisions.push({ slug: entry.slug, decision });
    },
  });
  const sel = revRoot.findAll((n) => n.dataset.memoryField === "decision")[0]!;
  sel.value = "拒绝";
  sel.dispatch("change");
  revRoot.findAll((n) => n.dataset.memoryAction === "save-next")[0]!.dispatch("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(decisions, [{ slug: "mem-7", decision: "拒绝" }]);
  revHandle.destroy();

  const healthRoot = fakeDoc.createElement("div");
  let jumpedPath = "";
  const healthHandle = mountMemoryHealthModalContent(healthRoot as unknown as HTMLElement, {
    report: health,
    onOpenMemory: (p) => {
      jumpedPath = p;
    },
  });
  healthRoot.findAll((n) => n.dataset.healthJump !== undefined)[0]!.dispatch("click");
  assert.ok(jumpedPath.startsWith("记忆/"));
  healthHandle.destroy();
});

test("Standalone context-layer-query.mjs CLI & MCP stdio server enforce private exclusion and external snippets cover all 7 clients", () => {
  const tmpVault = mkdtempSync(path.join(os.tmpdir(), "spiral-day-ctx-"));
  try {
    mkdirSync(path.join(tmpVault, "记忆"), { recursive: true });
    writeFileSync(
      path.join(tmpVault, "记忆", "cursor-rule.md"),
      "---\ntitle: BlockWriteQueue 原子写规范\ntype: 项目经验\nstate: 有效\ndate: 2026-12-01\n---\n所有日记写回必须走 BlockWriteQueue。\n",
    );
    writeFileSync(
      path.join(tmpVault, "记忆", "pending-draft.md"),
      "---\ntitle: 未审核草稿\nstate: 待审阅\n---\nBlockWriteQueue 草稿不应被外部检索返回。\n",
    );
    writeFileSync(
      path.join(tmpVault, "secret.md"),
      "---\nprivate: true\n---\nBlockWriteQueue TOP_SECRET_CANARY\n",
    );
    writeFileSync(
      path.join(tmpVault, "diary.md"),
      "Public note about BlockWriteQueue.\n- 🤖 AI auto-log line SECRET_AI_SUBTREE\n",
    );

    // 1. CLI --json mode
    const cliStdout = execFileSync(
      process.execPath,
      [
        "scripts/context-layer-query.mjs",
        "--vault",
        tmpVault,
        "--query",
        "BlockWriteQueue",
        "--json",
      ],
      { encoding: "utf8" },
    );
    const cliResult = JSON.parse(cliStdout) as {
      skippedPrivateCount: number;
      results: Array<{ path: string; excerpt: string }>;
    };
    assert.equal(cliResult.skippedPrivateCount, 1);
    assert.ok(cliResult.results.some((r) => r.path === "记忆/cursor-rule.md"));
    assert.ok(cliResult.results.every((r) => !r.path.includes("secret.md")));
    assert.ok(cliResult.results.every((r) => !r.path.includes("pending-draft.md")));
    assert.ok(cliResult.results.every((r) => !r.excerpt.includes("TOP_SECRET_CANARY")));
    assert.ok(cliResult.results.every((r) => !r.excerpt.includes("SECRET_AI_SUBTREE")));

    // 2. MCP stdio server mode (`initialize` + `tools/list` + `tools/call`)
    const mcpInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "search_memories", arguments: { query: "BlockWriteQueue", limit: 5 } },
      }),
    ].join("\n") + "\n";

    const mcpProc = spawnSync(
      process.execPath,
      ["scripts/context-layer-query.mjs", "--mcp", "--vault", tmpVault],
      { input: mcpInput, encoding: "utf8" },
    );
    assert.equal(mcpProc.status, 0);
    const lines = mcpProc.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.length, 3);
    const toolsList = (lines[1]!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.deepEqual(toolsList, ["search_memories", "search_notes"]);
    const toolText = ((lines[2]!.result as { content: Array<{ text: string }> }).content[0]!).text;
    assert.match(toolText, /cursor-rule\.md/);
    assert.doesNotMatch(toolText, /TOP_SECRET_CANARY/);
  } finally {
    rmSync(tmpVault, { recursive: true, force: true });
  }

  const snippets = buildExternalAgentConfigSnippets("/Users/me/Vault");
  assert.equal(snippets.length, 7);
  assert.deepEqual(
    snippets.map((s) => s.client),
    ["Claude Code", "Codex", "Cursor", "Antigravity", "Gemini CLI", "OpenCode", "DeepSeek Harness"],
  );
});
