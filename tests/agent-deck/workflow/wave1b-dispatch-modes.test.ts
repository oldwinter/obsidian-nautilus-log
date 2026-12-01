import assert from "node:assert/strict";
import test from "node:test";

import {
  AcpDispatcher,
  buildAgentCliInvocation,
} from "../../../src/agent-deck/dispatch/acp-dispatcher.ts";
import {
  composeDispatchContext,
  MAX_PARENT_CONTEXT_BLOCKS,
  MAX_PARENT_CONTEXT_CHARS,
  type VaultNoteLookupPort,
} from "../../../src/agent-deck/dispatch/context-composer.ts";
import { renderPromptDraftMarkdown } from "../../../src/agent-deck/dispatch/prompt-draft.ts";
import {
  buildAgentResumeInvocation,
  collectPendingReplies,
} from "../../../src/agent-deck/dispatch/reply-router.ts";
import type { DeduplicatedSession } from "../../../src/core/dedup.ts";
import { parseJournalDocument } from "../../../src/workspace/journal-parser.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";

function makeSession(overrides: Partial<DeduplicatedSession> & Pick<DeduplicatedSession, "sessionId" | "provider" | "status">): DeduplicatedSession {
  return Object.freeze({
    title: `Session ${overrides.sessionId}`,
    startedAtEpochMs: 1_000,
    lastActiveAtEpochMs: 2_000,
    activeMinutes: 1,
    usage: {},
    rounds: [],
    toolCalls: [],
    subsessionCount: 0,
    mergedSourceSessionIds: Object.freeze([]),
    ...overrides,
  }) as DeduplicatedSession;
}

test("dispatch and resume argv builders stay shell-free for opencode, qoder, workbuddy, and deepseek-harness", () => {
  const base = {
    permissionMode: "manual" as const,
    destination: "background" as const,
    title: "Audit",
  };
  const prompt = "Run audit; rm -rf /";

  const opencode = buildAgentCliInvocation({ ...base, provider: "opencode", prompt });
  assert.deepEqual(opencode, { command: "opencode", args: ["run", prompt] });

  const qoder = buildAgentCliInvocation({ ...base, provider: "qoder", prompt });
  assert.deepEqual(qoder, { command: "qoder", args: ["-p", prompt] });

  const workbuddy = buildAgentCliInvocation({ ...base, provider: "workbuddy", prompt });
  assert.deepEqual(workbuddy, { command: "workbuddy", args: ["-p", prompt] });

  const dsh = buildAgentCliInvocation({ ...base, provider: "deepseek-harness", prompt });
  assert.deepEqual(dsh, { command: "dsh", args: ["run", "--prompt", prompt] });

  const overridden = buildAgentCliInvocation({
    ...base,
    provider: "qoder",
    prompt: "hello",
    commandOverride: "/opt/qoder/bin/qoder",
  });
  assert.deepEqual(overridden, { command: "/opt/qoder/bin/qoder", args: ["-p", "hello"] });

  assert.deepEqual(
    buildAgentResumeInvocation("opencode", "sess-1", "continue; rm -rf /"),
    { command: "opencode", args: ["run", "--session", "sess-1", "continue; rm -rf /"] },
  );
  assert.deepEqual(
    buildAgentResumeInvocation("qoder", "sess-2", "go"),
    { command: "qoder", args: ["--resume", "sess-2", "-p", "go"] },
  );
  assert.deepEqual(
    buildAgentResumeInvocation("workbuddy", "sess-3", "go"),
    { command: "workbuddy", args: ["--resume", "sess-3", "-p", "go"] },
  );
  assert.deepEqual(
    buildAgentResumeInvocation("deepseek-harness", "sess-4", "go"),
    { command: "dsh", args: ["run", "--resume", "sess-4", "--prompt", "go"] },
  );
});

test("continue dispatch resumes the linked session without replacing prior links; redelegate appends a second link", async () => {
  const dailyPath = "2026-12-01.md";
  const initial = [
    "# 2026-12-01",
    "- DOING 给读书笔记 App 加全文搜索 ^task-1",
    "  - 🔗 [Claude: 给读书笔记 App 加全文搜索](agent-deck://session/claude/sess-1)",
    "",
    "### 待办",
    "- TODO 其他任务",
  ].join("\n");
  const port = new MemoryJournalTextPort({ [dailyPath]: initial });
  const queue = new BlockWriteQueue();
  const host = new MemoryHostPort();
  const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  host.setSpawnHandler((command, args) => {
    spawnCalls.push({ command, args });
    return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
  });
  const dispatcher = new AcpDispatcher({ host, queue, textPort: port });

  const continued = await dispatcher.dispatch({
    provider: "claude",
    permissionMode: "manual",
    destination: "background",
    prompt: "Continue with tests",
    title: "给读书笔记 App 加全文搜索",
    sourcePath: dailyPath,
    sourceAnchor: { blockId: "task-1" },
    dispatchMode: "continue",
    resumeSessionId: "sess-1",
  });
  assert.equal(continued.ok, true);
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0], {
    command: "claude",
    args: ["--resume", "sess-1", "-p", "Continue with tests"],
  });
  if (continued.ok) {
    assert.equal(continued.job.sessionId, "sess-1");
    assert.equal(continued.job.resumedSessionId, "sess-1");
    assert.equal(continued.job.dispatchMode, "continue");
  }

  const afterContinue = port.snapshot(dailyPath)!;
  assert.equal((afterContinue.match(/agent-deck:\/\/session\/claude\/sess-1/g) ?? []).length, 1);
  assert.match(afterContinue, /^- DELEGATED 给读书笔记 App 加全文搜索 \^task-1$/m);

  const redelegated = await dispatcher.dispatch({
    provider: "codex",
    permissionMode: "manual",
    destination: "background",
    prompt: "Re-delegate",
    title: "给读书笔记 App 加全文搜索",
    sourcePath: dailyPath,
    sourceAnchor: { blockId: "task-1" },
    dispatchMode: "redelegate",
  });
  assert.equal(redelegated.ok, true);
  assert.equal(spawnCalls.length, 2);
  const afterRedelegate = port.snapshot(dailyPath)!;
  assert.equal((afterRedelegate.match(/- 🔗 \[/g) ?? []).length, 2);
  assert.match(afterRedelegate, /agent-deck:\/\/session\/claude\/sess-1/);
  assert.match(afterRedelegate, /agent-deck:\/\/session\/codex\/disp-/);

  const missingResume = await dispatcher.dispatch({
    provider: "claude",
    permissionMode: "manual",
    destination: "background",
    prompt: "bad",
    title: "bad",
    dispatchMode: "continue",
  });
  assert.equal(missingResume.ok, false);
  assert.equal(!missingResume.ok && missingResume.code, "guardrail-blocked");

  dispatcher.dispose();
});

test("multi-session reply routing resolves the waiting/active session across all task links, never only sessionLinks[0]", () => {
  const markdown = [
    "- NEEDOK? 联合排查 ^task-shared",
    "  - 🔗 [Claude: 早会话](agent-deck://session/claude/sess-old)",
    "  - 🔗 [Codex: 晚会话](agent-deck://session/codex/sess-new)",
    "  - ❓ 发布 PDF 还是 HTML？",
  ].join("\n");
  const doc = parseJournalDocument("2026-12-01.md", markdown);

  const older = makeSession({
    sessionId: "sess-old",
    provider: "claude",
    status: "completed",
    title: "早会话",
    lastActiveAtEpochMs: 1_000,
  });
  const newer = makeSession({
    sessionId: "sess-new",
    provider: "codex",
    status: "completed",
    title: "晚会话",
    lastActiveAtEpochMs: 9_999,
  });
  const pending = collectPendingReplies([older, newer], doc);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.sessionId, "sess-new");
  assert.equal(pending[0]!.provider, "codex");

  const waiting = makeSession({
    sessionId: "sess-new",
    provider: "codex",
    status: "waiting-reply",
    title: "晚会话",
    lastActiveAtEpochMs: 9_999,
  });
  const prioritized = collectPendingReplies([older, waiting], doc);
  assert.equal(prioritized.length, 1);
  assert.equal(prioritized[0]!.sessionId, "sess-new");
});

test("subtask parent context collects bounded non-private ancestor notes, conclusions, and sessions; prompt draft renders them", async () => {
  const dailyPath = "2026-12-01.md";
  const markdown = [
    "- DOING [[SpiralDay]] 迭代工作流 ^root-1",
    "  - 负责人：老王",
    "  - #private 绝密预算 100 万",
    "  - 💬 已完成基础架构",
    "  - 🔗 [Claude: 父会话](agent-deck://session/claude/parent-1)",
    "  - TODO 实现全文搜索 ^child-1",
    "    - 需求：支持中文分词",
  ].join("\n");

  const vault: VaultNoteLookupPort = {
    async readNoteByLink() {
      return undefined;
    },
  };
  const ctx = await composeDispatchContext(dailyPath, markdown, 5, { vault });
  assert.deepEqual(ctx.parentBreadcrumbs, ["SpiralDay 迭代工作流"]);
  const blocks = ctx.parentContextBlocks ?? [];
  assert.ok(blocks.length > 0);
  assert.ok(blocks.length <= MAX_PARENT_CONTEXT_BLOCKS);

  const combined = blocks.map((block) => `${block.kind}:${block.content}`).join("\n");
  assert.match(combined, /负责人：老王/);
  assert.match(combined, /已完成基础架构/);
  assert.match(combined, /父会话/);
  assert.doesNotMatch(combined, /绝密/);
  assert.doesNotMatch(combined, /需求：支持中文分词/);
  assert.ok(
    combined.length <= MAX_PARENT_CONTEXT_CHARS + MAX_PARENT_CONTEXT_BLOCKS * 64,
    "parent context must stay tightly bounded",
  );

  const draft = renderPromptDraftMarkdown({
    context: ctx,
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
  });
  assert.match(draft, /## 上级任务上下文 \(Parent Context\)/);
  assert.match(draft, /负责人：老王/);
  assert.match(draft, /已完成基础架构/);
  assert.match(draft, /父会话/);
  assert.doesNotMatch(draft, /绝密/);
});
