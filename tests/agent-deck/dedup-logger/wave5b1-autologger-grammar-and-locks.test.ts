import assert from "node:assert/strict";
import test from "node:test";

import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";
import { syncSessionToJournal } from "../../../src/agent-deck/runtime/auto-logger.ts";
import { parseStructuredRoundChild } from "../../../src/core/grammar-v2.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
  type JournalPortWriteOutcome,
  type JournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";
import {
  extractInnerTrackSpansFromJournal,
  parseJournalDocument,
} from "../../../src/workspace/journal-parser.ts";
import { applyArchiveCompletedAiTasks } from "../../../src/workspace/journal-writer.ts";

test("P0-9, P1-10 & P2-4: AutoLogger updates timing in place, matches nested subtasks without hoisting grandchildren, preserves sibling provider rounds, and handles cross-midnight spans", async () => {
  const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const at = (h: number, m: number) => dayStart + (h * 60 + m) * 60_000;
  const toMin = (epochMs: number) => Math.floor((epochMs - dayStart) / 60_000);

  const dailyPath = "2026-12-01.md";
  const initial = [
    "# 2026-12-01",
    "### 正在做",
    "- DOING 父任务 ^blk-parent",
    "  - 🔗 [Claude: 父任务](agent-deck://session/claude/s-parent)",
    "  - DOING 子任务 A ^blk-sub",
    "    - ⏱ 10:05–10:10 · 共 5m",
    "    - 🔗 [Codex: 子任务 A](agent-deck://session/codex/s-sub)",
    "    - ① **任务**：子任务初版；**结论**：运行中",
    "  - 手动备注",
    "    - 备注细节",
  ].join("\n");

  const port = new MemoryJournalTextPort({ [dailyPath]: initial });
  const queue = new BlockWriteQueue();

  // 1. Repeated polling of active parent session updates `- ⏱` IN PLACE (never appends duplicates!)
  for (const endMin of [1, 2, 5]) {
    const parentSess: CollectedSession = {
      sessionId: "s-parent",
      provider: "claude",
      title: "父任务",
      status: "running",
      startedAtEpochMs: at(10, 0),
      lastActiveAtEpochMs: at(10, endMin),
      activeMinutes: endMin,
      usage: { totalTokens: 10_000 * endMin },
      rounds: [{ roundNumber: 1, userPrompt: "plan", taskSummary: "规划", conclusion: `进度 ${endMin}m`, toolCalls: [] }],
      toolCalls: [],
      boundBlockId: "blk-parent",
    };
    const res = await syncSessionToJournal(queue, port, dailyPath, parentSess, {
      minutesOfDayFromEpoch: toMin,
    });
    assert.equal(res.ok, true);
  }

  const afterParent = port.snapshot(dailyPath)!;
  const parentTimingMatches = afterParent.match(/^  - ⏱ 10:00–/gm) ?? [];
  assert.equal(parentTimingMatches.length, 1, "Active session must update its - ⏱ line in place, not append duplicates");
  assert.ok(afterParent.includes("  - ⏱ 10:00–10:05 · 共 5m"));

  // Nested subtask & its grandchildren MUST remain intact under `子任务 A`, NOT hoisted to parent!
  assert.ok(afterParent.includes("  - DOING 子任务 A ^blk-sub\n    - ⏱ 10:05–10:10 · 共 5m\n    - 🔗 [Codex: 子任务 A](agent-deck://session/codex/s-sub)\n    - ① **任务**：子任务初版；**结论**：运行中"));
  assert.ok(afterParent.includes("  - 手动备注\n    - 备注细节"));

  // 2. Syncing nested subtask session matches `^blk-sub` recursively (no duplicate top-level task!)
  const subSess: CollectedSession = {
    sessionId: "s-sub",
    provider: "codex",
    title: "子任务 A",
    status: "completed",
    startedAtEpochMs: at(10, 5),
    lastActiveAtEpochMs: at(10, 18),
    activeMinutes: 13,
    usage: { totalTokens: 42_000 },
    rounds: [{ roundNumber: 1, userPrompt: "sub", taskSummary: "子任务终版", conclusion: "单测全绿", tokens: 42_000, toolCalls: [] }],
    toolCalls: [],
    boundBlockId: "blk-sub",
  };
  const subRes = await syncSessionToJournal(queue, port, dailyPath, subSess, {
    minutesOfDayFromEpoch: toMin,
  });
  assert.equal(subRes.ok, true);
  if (subRes.ok) assert.equal(subRes.action, "updated");

  const afterSub = port.snapshot(dailyPath)!;
  assert.equal((afterSub.match(/\^blk-sub/g) ?? []).length, 1, "Nested subtask must be updated in place, not duplicated");
  assert.ok(afterSub.includes("  - TOREVIEW 子任务 A ^blk-sub"));
  assert.ok(afterSub.includes("    - ⏱ 10:05–10:18 · 共 13m"));
  assert.ok(afterSub.includes("    - ① **任务**：子任务终版；**结论**：单测全绿 42k tok"));

  // 3. Multi-provider sessions sharing one task preserve BOTH providers' rounds + emit 🤖 协作汇总
  const sharedPath = "2026-12-01-shared.md";
  const sharedPort = new MemoryJournalTextPort({
    [sharedPath]: "### 正在做\n- DOING 联合排查 ^blk-shared\n",
  });
  const claudeShared: CollectedSession = {
    sessionId: "sh-claude",
    provider: "claude",
    title: "联合排查",
    status: "running",
    startedAtEpochMs: at(11, 0),
    lastActiveAtEpochMs: at(11, 20),
    activeMinutes: 20,
    usage: { totalTokens: 100_000 },
    rounds: [{ roundNumber: 1, userPrompt: "a", taskSummary: "Claude 审计", conclusion: "发现根因", tokens: 100_000, toolCalls: [] }],
    toolCalls: [],
    boundBlockId: "blk-shared",
  };
  const codexShared: CollectedSession = {
    sessionId: "sh-codex",
    provider: "codex",
    title: "联合排查",
    status: "completed",
    startedAtEpochMs: at(11, 10),
    lastActiveAtEpochMs: at(11, 30),
    activeMinutes: 20,
    usage: { totalTokens: 150_000 },
    rounds: [{ roundNumber: 2, userPrompt: "b", taskSummary: "Codex 修复", conclusion: "补齐回归", tokens: 150_000, toolCalls: [] }],
    toolCalls: [],
    boundBlockId: "blk-shared",
  };
  await syncSessionToJournal(queue, sharedPort, sharedPath, claudeShared, { minutesOfDayFromEpoch: toMin }, [claudeShared, codexShared]);
  await syncSessionToJournal(queue, sharedPort, sharedPath, codexShared, { minutesOfDayFromEpoch: toMin }, [claudeShared, codexShared]);

  const afterShared = sharedPort.snapshot(sharedPath)!;
  assert.ok(afterShared.includes("[Claude] **任务**：Claude 审计；**结论**：发现根因"));
  assert.ok(afterShared.includes("[Codex] **任务**：Codex 修复；**结论**：补齐回归"));
  assert.ok(afterShared.includes("🤖 协作汇总"));

  // 4. Cross-midnight session (23:45 -> 00:15 next day) preserves 23:45–00:15 and produces an inner-track span!
  const midnightPath = "2026-12-01-night.md";
  const midnightPort = new MemoryJournalTextPort({ [midnightPath]: "### 正在做\n" });
  const nightSess: CollectedSession = {
    sessionId: "night-1",
    provider: "claude",
    title: "深夜发布",
    status: "completed",
    startedAtEpochMs: at(23, 45),
    lastActiveAtEpochMs: at(24, 15),
    activeMinutes: 30,
    usage: { totalTokens: 50_000 },
    rounds: [{ roundNumber: 1, userPrompt: "n", taskSummary: "跨午夜构建", conclusion: "成功", toolCalls: [] }],
    toolCalls: [],
  };
  await syncSessionToJournal(queue, midnightPort, midnightPath, nightSess, {
    minutesOfDayFromEpoch: (ms) => Math.floor((ms - dayStart) / 60_000) % 1440,
  });
  const nightMd = midnightPort.snapshot(midnightPath)!;
  assert.ok(nightMd.includes("- ⏱ 23:45–00:15 · 共 30m"), `Expected cross-midnight timing, got:\n${nightMd}`);

  const parsedNight = parseJournalDocument(midnightPath, nightMd);
  const nightSpans = extractInnerTrackSpansFromJournal(parsedNight);
  assert.equal(nightSpans.length, 1, "Cross-midnight timing block must not be silently dropped");
  assert.equal(nightSpans[0]!.startMinutes, 23 * 60 + 45);
  assert.equal(nightSpans[0]!.endMinutes, 1440);
});

test("P1-10: parseStructuredRoundChild parses [Provider] badges, offload wikilinks in either order, tokens, and concise summaries", () => {
  const withOffloadBeforeTokens = parseStructuredRoundChild(
    "  - ④ [Claude] **任务**：深度输出；**结论**：生成完整架构回复 · [[Agent Deck/长回复/foo|查看完整回复]] 200k tok 📌",
    4,
  );
  assert.ok(withOffloadBeforeTokens);
  assert.equal(withOffloadBeforeTokens.roundNumber, 4);
  assert.equal(withOffloadBeforeTokens.provider, "claude");
  assert.equal(withOffloadBeforeTokens.taskSummary, "深度输出");
  assert.equal(withOffloadBeforeTokens.conclusion, "生成完整架构回复");
  assert.equal(withOffloadBeforeTokens.tokens, 200_000);
  assert.equal(withOffloadBeforeTokens.pinned, true);

  const withOffloadAfterTokens = parseStructuredRoundChild(
    "  - ② [Codex] **任务**：补单测；**结论**：全部通过 12.5k tok · [[Agent Deck/长回复/bar|查看完整回复]]",
    5,
  );
  assert.ok(withOffloadAfterTokens);
  assert.equal(withOffloadAfterTokens.provider, "codex");
  assert.equal(withOffloadAfterTokens.tokens, 12_500);
  assert.equal(withOffloadAfterTokens.conclusion, "全部通过");

  const concise = parseStructuredRoundChild("  - ① 梳理模块 — 完成边界检查", 6);
  assert.ok(concise);
  assert.equal(concise.taskSummary, "梳理模块");
  assert.equal(concise.conclusion, "完成边界检查");
});

test("P2-15: applyArchiveCompletedAiTasks acquires two-file locks in deterministic sorted order (zero AB/BA deadlock)", async () => {
  const files = new Map<string, string>([
    ["A.md", "### 已完成\n- DONE @claude 任务 A ^a1\n  - ⏱ 10:00–10:15 · 共 15m\n"],
    ["B.md", "### 已完成\n- DONE @codex 任务 B ^b1\n  - ⏱ 11:00–11:15 · 共 15m\n"],
  ]);

  const delayedPort: JournalTextPort = {
    async read(p: string) {
      await new Promise((r) => setTimeout(r, 5));
      return files.get(p);
    },
    async write(p: string, expectedBefore: string, nextContent: string): Promise<JournalPortWriteOutcome> {
      await new Promise((r) => setTimeout(r, 5));
      if (files.get(p) !== expectedBefore) return Object.freeze({ ok: false, code: "source-changed" });
      files.set(p, nextContent);
      return Object.freeze({ ok: true });
    },
    async create(p: string, content: string): Promise<JournalPortWriteOutcome> {
      await new Promise((r) => setTimeout(r, 5));
      files.set(p, content);
      return Object.freeze({ ok: true });
    },
  };

  const queue = new BlockWriteQueue();
  const [res1, res2] = await Promise.all([
    applyArchiveCompletedAiTasks(queue, delayedPort, "A.md", "B.md", "2026-12-01"),
    applyArchiveCompletedAiTasks(queue, delayedPort, "B.md", "A.md", "2026-12-01"),
  ]);

  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(queue.pendingPaths, 0);
});
