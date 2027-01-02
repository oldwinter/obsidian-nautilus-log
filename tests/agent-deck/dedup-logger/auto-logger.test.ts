import assert from "node:assert/strict";
import test from "node:test";

import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";
import { syncSessionToJournal } from "../../../src/agent-deck/runtime/auto-logger.ts";
import { normalizeProviderId } from "../../../src/core/grammar-v2.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";

function makeMinutesMapper(dayStart: number): (epochMs: number) => number {
  return (epochMs) => Math.max(0, Math.round((epochMs - dayStart) / 60_000));
}

test("auto-logger inserts unbound sessions, preserves manual title/progress/pins, respects verbosity tiers, offloads long replies, and merges multi-agent metrics", async () => {
  const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const at = (hour: number, min: number) => dayStart + (hour * 60 + min) * 60_000;
  const toMin = makeMinutesMapper(dayStart);

  const dailyPath = "2026-12-01.md";
  const initialDaily = [
    "# 2026-12-01",
    "### 正在做",
    "- DOING [#A] 用户手工改写的标题 25% 1h ^blk-manual",
    "  - 🔗 [Claude: 旧标题](agent-deck://session/claude/ses-1)",
    "  - ① **任务**：关键架构定稿；**结论**：保留手动置顶轮次 📌",
    "### 待办",
    "- TODO 普通待办",
  ].join("\n");

  const port = new MemoryJournalTextPort({ [dailyPath]: initialDaily });
  const queue = new BlockWriteQueue();

  const longReply = "详细架构分析与代码审查结论。".repeat(120); // > 1200 chars
  const claudeSession: CollectedSession = {
    sessionId: "ses-1",
    provider: "claude",
    title: "Agent 自动标题不应覆盖手工标题",
    projectName: "spiral",
    status: "completed",
    startedAtEpochMs: at(10, 0),
    lastActiveAtEpochMs: at(10, 35),
    activeMinutes: 35,
    usage: { totalTokens: 600_000 },
    rounds: [
      { roundNumber: 1, userPrompt: "p1", taskSummary: "轮次1", conclusion: "结论1", toolCalls: [] },
      { roundNumber: 2, userPrompt: "p2", taskSummary: "轮次2", conclusion: "结论2", toolCalls: [] },
      { roundNumber: 3, userPrompt: "p3", taskSummary: "轮次3", conclusion: "结论3", toolCalls: [] },
      {
        roundNumber: 4,
        userPrompt: "p4",
        taskSummary: "深度输出",
        conclusion: "生成完整架构长回复",
        assistantReply: longReply,
        tokens: 200_000,
        toolCalls: [],
      },
    ],
    toolCalls: [],
  };

  const codexCompanion: CollectedSession = {
    sessionId: "ses-2",
    provider: "codex",
    title: "补充单测",
    projectName: "spiral",
    status: "completed",
    startedAtEpochMs: at(10, 20),
    lastActiveAtEpochMs: at(10, 50),
    activeMinutes: 30,
    usage: { totalTokens: 900_000 },
    rounds: [
      { roundNumber: 1, userPrompt: "test", taskSummary: "补单测", conclusion: "全绿", toolCalls: [] },
    ],
    toolCalls: [],
  };

  // Sync matched session with concise verbosity (keeps latest 2 unpinned + pinned 📌) + multi-session group + long reply offload
  const res = await syncSessionToJournal(
    queue,
    port,
    dailyPath,
    claudeSession,
    {
      verbosity: "concise",
      timingWriteStyle: "child-block",
      maxInlineReplyChars: 1_200,
      longReplyFolder: "Agent Deck/长回复",
      minutesOfDayFromEpoch: toMin,
    },
    [claudeSession, codexCompanion],
  );

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.action, "updated");
    assert.equal(res.blockId, "blk-manual");
    assert.equal(res.offloadedPaths.length, 1);
  }

  const updated = port.snapshot(dailyPath)!;
  // Manual title & manual inline progress `25%` & estimate `1h` MUST be preserved; status advances DOING -> TOREVIEW
  assert.ok(updated.includes("- TOREVIEW [#A] 用户手工改写的标题 25% 1h ^blk-manual"));
  // Pinned 📌 round 1 MUST stay intact
  assert.ok(updated.includes("- ① **任务**：关键架构定稿；**结论**：保留手动置顶轮次 📌"));
  // Concise tier keeps latest 2 unpinned (rounds 3 & 4) and folds older unpinned round 2
  assert.ok(updated.includes("已折叠 1 轮历史记录"));
  // Non-destructive `- ⏱` timing child written
  assert.ok(updated.includes("- ⏱ 10:00–10:35 · 共 35m"));
  // Combined multi-session summary with purple token cylinders
  assert.ok(updated.includes("🤖 协作汇总 · 共 50m · 🛢 1.5M tok · 🟣🟣🟣 (2 个会话)"));
  // Long reply offloaded to standalone note and wikilinked
  assert.ok(updated.includes("[[Agent Deck/长回复/"));
  if (res.ok) {
    const offloadedContent = port.snapshot(res.offloadedPaths[0]!);
    assert.ok(offloadedContent?.includes(longReply));
  }

  // Unbound external session (M03/M19) auto-inserts cleanly under ### 正在做
  const externalSession: CollectedSession = {
    sessionId: "ext-99",
    provider: "antigravity",
    title: "外部自动采集会话",
    projectName: "docs-site",
    status: "running",
    startedAtEpochMs: at(14, 0),
    lastActiveAtEpochMs: at(14, 20),
    activeMinutes: 20,
    usage: { totalTokens: 45_000 },
    rounds: [{ roundNumber: 1, userPrompt: "draft", taskSummary: "起草说明", conclusion: "完成初稿", toolCalls: [] }],
    toolCalls: [],
  };
  const extRes = await syncSessionToJournal(queue, port, dailyPath, externalSession, {
    minutesOfDayFromEpoch: toMin,
  });
  assert.equal(extRes.ok, true);
  if (extRes.ok) assert.equal(extRes.action, "inserted");
  assert.ok(port.snapshot(dailyPath)!.includes("外部自动采集会话 [[docs-site]]"));
});

test("concurrent multi-session auto-logging through BlockWriteQueue preserves all 5 parallel sessions without race or lost writes", async () => {
  const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const toMin = makeMinutesMapper(dayStart);
  const dailyPath = "2026-12-01.md";
  const port = new MemoryJournalTextPort({ [dailyPath]: "# Today\n### 正在做\n" });
  const queue = new BlockWriteQueue();

  const parallelSessions: CollectedSession[] = Array.from({ length: 5 }, (_, idx) => ({
    sessionId: `parallel-${idx + 1}`,
    provider: idx % 2 === 0 ? "claude" : "codex",
    title: `Concurrent Session ${idx + 1}`,
    status: "running",
    startedAtEpochMs: dayStart + (9 * 60 + idx * 10) * 60_000,
    lastActiveAtEpochMs: dayStart + (9 * 60 + idx * 10 + 15) * 60_000,
    activeMinutes: 15,
    usage: { totalTokens: 10_000 * (idx + 1) },
    rounds: [{ roundNumber: 1, userPrompt: `p${idx}`, taskSummary: `Task ${idx + 1}`, conclusion: "OK", toolCalls: [] }],
    toolCalls: [],
  }));

  const outcomes = await Promise.all(
    parallelSessions.map((s) =>
      syncSessionToJournal(queue, port, dailyPath, s, { minutesOfDayFromEpoch: toMin }),
    ),
  );
  for (const outcome of outcomes) assert.equal(outcome.ok, true);

  const finalDoc = port.snapshot(dailyPath)!;
  for (let i = 1; i <= 5; i += 1) {
    assert.ok(finalDoc.includes(`Concurrent Session ${i}`), `Missing Concurrent Session ${i}`);
  }
  assert.equal(queue.pendingPaths, 0);
});

test("Wave 5C (5A P1-3): sibling provider preserves prior unbadged rounds and multi-word provider labels (T3 Code, Grok Bot) never self-duplicate", async () => {
  assert.equal(normalizeProviderId("T3 Code"), "t3-code");
  assert.equal(normalizeProviderId("Grok Bot"), "grok-bot");
  assert.equal(normalizeProviderId("Doubao"), "doubao-work");

  const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const at = (h: number, m: number) => dayStart + (h * 60 + m) * 60_000;
  const toMin = makeMinutesMapper(dayStart);
  const dailyPath = "2026-12-01.md";
  const port = new MemoryJournalTextPort({
    [dailyPath]: "# 2026-12-01\n- DOING Build feature ^t1\n",
  });
  const queue = new BlockWriteQueue();

  const claudeSess: CollectedSession = {
    sessionId: "sess-claude-1",
    provider: "claude",
    title: "Claude work",
    status: "completed",
    boundBlockId: "t1",
    startedAtEpochMs: at(17, 55),
    lastActiveAtEpochMs: at(17, 59),
    activeMinutes: 4,
    usage: { totalTokens: 12_000 },
    rounds: [{ roundNumber: 1, userPrompt: "build", taskSummary: "Implement API", conclusion: "Implemented API", toolCalls: [] }],
    toolCalls: [],
  };
  const codexSess: CollectedSession = {
    sessionId: "sess-codex-1",
    provider: "codex",
    title: "Codex review",
    status: "completed",
    boundBlockId: "t1",
    startedAtEpochMs: at(17, 58),
    lastActiveAtEpochMs: at(18, 0),
    activeMinutes: 2,
    usage: { totalTokens: 8_000 },
    rounds: [{ roundNumber: 1, userPrompt: "review", taskSummary: "Review API", conclusion: "Reviewed API", toolCalls: [] }],
    toolCalls: [],
  };

  // 1. Claude syncs solo (standard -> unbadged round)
  await syncSessionToJournal(queue, port, dailyPath, claudeSess, { verbosity: "standard", minutesOfDayFromEpoch: toMin });
  assert.match(port.snapshot(dailyPath)!, /Implement API/);

  // 2. Codex joins same task -> MUST preserve Claude's unbadged round (backfilling [Claude]) and keep both across re-syncs
  await syncSessionToJournal(queue, port, dailyPath, codexSess, { verbosity: "standard", minutesOfDayFromEpoch: toMin });
  await syncSessionToJournal(queue, port, dailyPath, codexSess, { verbosity: "standard", minutesOfDayFromEpoch: toMin });
  await syncSessionToJournal(queue, port, dailyPath, claudeSess, { verbosity: "standard", minutesOfDayFromEpoch: toMin });
  const afterBoth = port.snapshot(dailyPath)!;
  assert.equal((afterBoth.match(/Implement API/g) ?? []).length, 1, "Claude round must be preserved exactly once");
  assert.equal((afterBoth.match(/Review API/g) ?? []).length, 1, "Codex round must be preserved exactly once");

  // 3. t3-code & grok-bot under detailed verbosity (3 repeated syncs) -> ZERO self-duplication
  for (const prov of ["t3-code", "grok-bot"] as const) {
    const pPort = new MemoryJournalTextPort({
      [dailyPath]: `# 2026-12-01\n- DOING Task for ${prov} ^blk-${prov}\n`,
    });
    const sess: CollectedSession = {
      sessionId: `sess-${prov}`,
      provider: prov,
      title: `${prov} work`,
      status: "completed",
      boundBlockId: `blk-${prov}`,
      startedAtEpochMs: at(10, 0),
      lastActiveAtEpochMs: at(10, 10),
      activeMinutes: 10,
      usage: { totalTokens: 5_000 },
      rounds: [{ roundNumber: 1, userPrompt: "go", taskSummary: "Implement API", conclusion: "Done", toolCalls: [] }],
      toolCalls: [],
    };
    for (let i = 0; i < 3; i += 1) {
      await syncSessionToJournal(queue, pPort, dailyPath, sess, { verbosity: "detailed", minutesOfDayFromEpoch: toMin });
    }
    const md = pPort.snapshot(dailyPath)!;
    assert.equal((md.match(/Implement API/g) ?? []).length, 1, `${prov} must not self-duplicate rounds`);
  }
});

test("concise recordAllRounds resyncs with >120-char or empty conclusions stay idempotent and long sessionIds get unique offload slugs", async () => {
  const queue = new BlockWriteQueue();
  const dailyPath = "2026-12-01.md";
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const at = (h: number, m: number) => baseMs + (h * 60 + m) * 60_000;
  const toMin = (ms: number) => Math.floor((ms - baseMs) / 60_000);

  const longConclusion = "Implemented full incremental indexing pipeline ".repeat(5).trim();
  assert.ok(longConclusion.length > 120);
  const port = new MemoryJournalTextPort({
    [dailyPath]: "# 2026-12-01\n- DOING Long summary task ^blk-long\n",
  });
  const sess: CollectedSession = {
    sessionId: "sess-long-concise-1",
    provider: "claude",
    title: "Long summary task",
    status: "completed",
    boundBlockId: "blk-long",
    startedAtEpochMs: at(9, 0),
    lastActiveAtEpochMs: at(9, 15),
    activeMinutes: 15,
    usage: { totalTokens: 12_000 },
    rounds: [
      { roundNumber: 1, userPrompt: "run", taskSummary: "Build", conclusion: longConclusion, toolCalls: [] },
      { roundNumber: 2, userPrompt: "verify", taskSummary: "", conclusion: "", toolCalls: [] },
    ],
    toolCalls: [],
  };

  for (let i = 0; i < 3; i += 1) {
    await syncSessionToJournal(queue, port, dailyPath, sess, {
      verbosity: "concise",
      recordAllRounds: true,
      minutesOfDayFromEpoch: toMin,
    });
  }
  const md = port.snapshot(dailyPath)!;
  const conclusionBullets = md.split("\n").filter((l) => l.includes("- 💬 "));
  assert.equal(conclusionBullets.length, 2, "repeated concise resyncs must not duplicate truncated or fallback - 💬 lines");

  // Long sessionIds sharing a >48-char prefix must produce distinct offload paths
  const prefix = "11111111-2222-3333-4444-555555555555-extra-padding-shared";
  const offloadPort = new MemoryJournalTextPort({ [dailyPath]: "# 2026-12-01\n" });
  const makeLongReplySess = (suffix: string): CollectedSession => ({
    sessionId: `${prefix}-${suffix}`,
    provider: "claude",
    title: "Shared long reply",
    status: "completed",
    startedAtEpochMs: at(10, 0),
    lastActiveAtEpochMs: at(10, 10),
    activeMinutes: 10,
    usage: {},
    rounds: [{
      roundNumber: 1,
      userPrompt: "write",
      taskSummary: "Write",
      conclusion: "Done",
      assistantReply: `Reply ${suffix} ` + "x".repeat(1_500),
      toolCalls: [],
    }],
    toolCalls: [],
  });
  const o1 = await syncSessionToJournal(queue, offloadPort, dailyPath, makeLongReplySess("sub1"), {
    maxInlineReplyChars: 200,
    minutesOfDayFromEpoch: toMin,
  });
  const o2 = await syncSessionToJournal(queue, offloadPort, dailyPath, makeLongReplySess("sub2"), {
    maxInlineReplyChars: 200,
    minutesOfDayFromEpoch: toMin,
  });
  assert.equal(o1.ok, true);
  assert.equal(o2.ok, true);
  if (!o1.ok || !o2.ok) throw new Error("expected offload syncs to succeed");
  assert.equal(o1.offloadedPaths.length, 1);
  assert.equal(o2.offloadedPaths.length, 1);
  assert.notEqual(o1.offloadedPaths[0], o2.offloadedPaths[0]);
});
