import assert from "node:assert/strict";
import test from "node:test";

import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";
import {
  liveAutoLoggerOptions,
  sortSessionsParentFirst,
  syncSessionToJournal,
  syncSessionsToJournal,
} from "../../../src/agent-deck/runtime/auto-logger.ts";
import { parseV2ListLine } from "../../../src/core/grammar-v2.ts";
import { DEFAULT_V2_SETTINGS } from "../../../src/runtime/v2-settings.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";

const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
const at = (hour: number, minute: number) => dayStart + (hour * 60 + minute) * 60_000;
const toMin = (epochMs: number) => Math.round((epochMs - dayStart) / 60_000);

function makeSession(overrides: Partial<CollectedSession> & Pick<CollectedSession, "sessionId" | "title" | "status">): CollectedSession {
  return Object.freeze({
    provider: "claude",
    startedAtEpochMs: at(10, 0),
    lastActiveAtEpochMs: at(10, 15),
    activeMinutes: 15,
    usage: {},
    rounds: [],
    toolCalls: [],
    ...overrides,
  }) as CollectedSession;
}

test("liveAutoLoggerOptions opts the live pipeline into recordAllRounds while honoring user verbosity", () => {
  const options = liveAutoLoggerOptions(DEFAULT_V2_SETTINGS);
  assert.equal(options.recordAllRounds, true);
  assert.equal(options.verbosity, DEFAULT_V2_SETTINGS.recordVerbosity);
  assert.equal(options.timingWriteStyle, DEFAULT_V2_SETTINGS.timingWriteStyle);
  assert.equal(options.unboundInsertHeading, DEFAULT_V2_SETTINGS.unboundInsertHeading);
});

test("recordAllRounds retains every round across concise/standard/detailed tiers and stays idempotent", async () => {
  const rounds = Array.from({ length: 6 }, (_, index) => ({
    roundNumber: index + 1,
    userPrompt: `prompt ${index + 1}`,
    taskSummary: `任务${index + 1}`,
    conclusion: `结论${index + 1}`,
    tokens: 1_000 * (index + 1),
    toolCalls: [],
  }));

  for (const verbosity of ["concise", "standard", "detailed"] as const) {
    const dailyPath = `2026-12-01-${verbosity}.md`;
    const port = new MemoryJournalTextPort({ [dailyPath]: "# 2026-12-01\n- DOING 多轮任务 ^t1\n" });
    const queue = new BlockWriteQueue();
    const session = makeSession({
      sessionId: `rounds-${verbosity}`,
      title: "多轮任务",
      status: "completed",
      boundBlockId: "t1",
      usage: { totalTokens: 21_000 },
      rounds,
    });

    await syncSessionToJournal(queue, port, dailyPath, session, {
      verbosity,
      recordAllRounds: true,
      minutesOfDayFromEpoch: toMin,
    });
    const first = port.snapshot(dailyPath)!;
    assert.doesNotMatch(first, /已折叠/);
    for (let index = 1; index <= 6; index += 1) {
      assert.ok(first.includes(`结论${index}`), `${verbosity} must retain round ${index}`);
    }
    if (verbosity === "concise") {
      assert.equal((first.match(/- 💬 /g) ?? []).length, 6);
      assert.equal((first.match(/①|②|③|④|⑤|⑥/g) ?? []).length, 0);
    } else {
      assert.equal((first.match(/- [①②③④⑤⑥] /g) ?? []).length, 6);
      assert.equal((first.match(/- 💬 /g) ?? []).length, 0);
    }

    await syncSessionToJournal(queue, port, dailyPath, session, {
      verbosity,
      recordAllRounds: true,
      minutesOfDayFromEpoch: toMin,
    });
    const second = port.snapshot(dailyPath)!;
    assert.equal(second, first, `${verbosity} resync must be byte-identical`);
    assert.equal((second.match(/结论1/g) ?? []).length, 1);
  }
});

test("nested subagents indent under the parent task, transition DOING -> DONE, fold the link into ⏱ timing, and never duplicate", async () => {
  const dailyPath = "2026-12-01-subagent.md";
  const port = new MemoryJournalTextPort({ [dailyPath]: "# 2026-12-01\n- DOING 父任务 ^parent-1\n" });
  const queue = new BlockWriteQueue();

  const parent = makeSession({
    sessionId: "parent-sess",
    title: "父任务",
    status: "running",
    boundBlockId: "parent-1",
    startedAtEpochMs: at(10, 0),
    lastActiveAtEpochMs: at(10, 12),
    activeMinutes: 12,
    rounds: [{ roundNumber: 1, userPrompt: "p", taskSummary: "父规划", conclusion: "规划完成", toolCalls: [] }],
  });
  await syncSessionToJournal(queue, port, dailyPath, parent, { minutesOfDayFromEpoch: toMin });

  const child = makeSession({
    sessionId: "sub-sess-abc123",
    title: "扫描代码库",
    status: "running",
    parentSessionId: "parent-sess",
    startedAtEpochMs: at(10, 5),
    lastActiveAtEpochMs: at(10, 8),
    activeMinutes: 3,
    usage: { totalTokens: 42_000 },
    rounds: [{ roundNumber: 1, userPrompt: "scan", taskSummary: "扫描", conclusion: "找到入口", toolCalls: [] }],
  });
  const first = await syncSessionToJournal(queue, port, dailyPath, child, { minutesOfDayFromEpoch: toMin });
  assert.equal(first.ok, true);

  const running = port.snapshot(dailyPath)!;
  const headerMatch = /^  - DOING 10:05 🤖 扫描代码库 \^(ad-sub-[a-z0-9]+)$/m.exec(running);
  assert.ok(headerMatch, `expected nested subagent header, got:\n${running}`);
  const subagentId = headerMatch[1]!.replace(/^ad-sub-/, "");
  assert.ok(running.includes(`    - 🔗 子代理 \`${subagentId}\``));
  assert.ok(running.includes("- DOING 父任务 ^parent-1"));
  assert.ok(running.includes("agent-deck://session/claude/parent-sess"));

  await syncSessionToJournal(queue, port, dailyPath, child, { minutesOfDayFromEpoch: toMin });
  const repeated = port.snapshot(dailyPath)!;
  assert.equal((repeated.match(/扫描代码库/g) ?? []).length, 1, "child subagent must not duplicate");
  assert.equal((repeated.match(/子代理 `/g) ?? []).length, 1);

  const completedChild = makeSession({
    ...child,
    status: "completed",
    lastActiveAtEpochMs: at(10, 18),
    activeMinutes: 13,
  });
  await syncSessionToJournal(queue, port, dailyPath, completedChild, { minutesOfDayFromEpoch: toMin });
  const completed = port.snapshot(dailyPath)!;
  assert.ok(completed.includes("  - DONE 10:05 🤖 扫描代码库"));
  assert.ok(completed.includes(`    - ⏱ 10:05–10:18 · 共 13m · 42k tok · 子代理 \`${subagentId}\``));
  assert.equal((completed.match(/🔗 子代理/g) ?? []).length, 0, "completion folds the subagent link into ⏱");
  assert.equal((completed.match(/扫描代码库/g) ?? []).length, 1);

  // Batch helper sorts parents before children even when the caller passes child first
  const batchPath = "2026-12-01-batch.md";
  const batchPort = new MemoryJournalTextPort({ [batchPath]: "# 2026-12-01\n- DOING 批父 ^p2\n" });
  const batchParent = makeSession({
    sessionId: "batch-parent",
    title: "批父",
    status: "running",
    boundBlockId: "p2",
    startedAtEpochMs: at(11, 0),
    lastActiveAtEpochMs: at(11, 5),
    activeMinutes: 5,
  });
  const batchChild = makeSession({
    sessionId: "batch-child",
    title: "批子",
    status: "running",
    parentSessionId: "batch-parent",
    startedAtEpochMs: at(11, 1),
    lastActiveAtEpochMs: at(11, 4),
    activeMinutes: 3,
  });
  await syncSessionsToJournal(queue, batchPort, batchPath, [batchChild, batchParent], {
    minutesOfDayFromEpoch: toMin,
  });
  const batchMd = batchPort.snapshot(batchPath)!;
  assert.match(batchMd, /^  - DOING 11:01 🤖 批子 \^ad-sub-/m);
});

test("waiting approval writes one idempotent ❓ line, rate limits map to HITLIMIT, and completed timing folds tokens + session link", async () => {
  const dailyPath = "2026-12-01-status.md";
  const port = new MemoryJournalTextPort({ [dailyPath]: "# 2026-12-01\n- DOING 等你任务 ^q1\n" });
  const queue = new BlockWriteQueue();

  const waiting = makeSession({
    sessionId: "q1-sess",
    title: "等你任务",
    status: "waiting-reply",
    boundBlockId: "q1",
    startedAtEpochMs: at(9, 0),
    lastActiveAtEpochMs: at(9, 10),
    activeMinutes: 10,
    usage: { totalTokens: 12_000 },
    progress: { pendingApprovalTool: "Write", pendingApprovalTarget: "src/search.ts" },
    rounds: [{ roundNumber: 1, userPrompt: "go", taskSummary: "实现", conclusion: "等待批准", toolCalls: [] }],
  });
  await syncSessionToJournal(queue, port, dailyPath, waiting, { minutesOfDayFromEpoch: toMin });
  const waitingMd = port.snapshot(dailyPath)!;
  assert.match(waitingMd, /^- NEEDOK\? 等你任务 \^q1$/m);
  assert.equal((waitingMd.match(/- ❓ Write: src\/search\.ts \^ad-q-/g) ?? []).length, 1);

  await syncSessionToJournal(queue, port, dailyPath, waiting, { minutesOfDayFromEpoch: toMin });
  assert.equal((port.snapshot(dailyPath)!.match(/- ❓ /g) ?? []).length, 1, "❓ must stay idempotent");

  const running = makeSession({
    ...waiting,
    status: "running",
    progress: {},
    lastActiveAtEpochMs: at(9, 20),
    activeMinutes: 20,
  });
  await syncSessionToJournal(queue, port, dailyPath, running, { minutesOfDayFromEpoch: toMin });
  const runningMd = port.snapshot(dailyPath)!;
  assert.match(runningMd, /^- DOING 等你任务 \^q1$/m);
  assert.equal((runningMd.match(/- ❓ /g) ?? []).length, 0, "❓ is removed once the approval resolves");

  const hitLimit = makeSession({
    ...running,
    status: "rate-limited",
    lastActiveAtEpochMs: at(9, 30),
    activeMinutes: 30,
  });
  await syncSessionToJournal(queue, port, dailyPath, hitLimit, { minutesOfDayFromEpoch: toMin });
  assert.match(port.snapshot(dailyPath)!, /^- HITLIMIT 等你任务 \^q1$/m);

  const completed = makeSession({
    ...running,
    status: "completed",
    lastActiveAtEpochMs: at(9, 45),
    activeMinutes: 45,
    usage: { totalTokens: 600_000 },
  });
  await syncSessionToJournal(queue, port, dailyPath, completed, { minutesOfDayFromEpoch: toMin });
  const completedMd = port.snapshot(dailyPath)!;
  assert.match(completedMd, /^- TOREVIEW 等你任务 \^q1$/m);
  assert.ok(
    completedMd.includes(
      "- ⏱ 09:00–09:45 · 共 45m · 600k tok · [Claude](agent-deck://session/claude/q1-sess)",
    ),
    `expected folded completed timing, got:\n${completedMd}`,
  );

  // User-confirmed DONE tasks keep DONE while still folding timing metadata
  const donePath = "2026-12-01-done.md";
  const donePort = new MemoryJournalTextPort({ [donePath]: "# 2026-12-01\n- DONE 已确认任务 ^d1\n" });
  await syncSessionToJournal(
    queue,
    donePort,
    donePath,
    makeSession({
      sessionId: "done-sess",
      title: "已确认任务",
      status: "completed",
      boundBlockId: "d1",
      startedAtEpochMs: at(14, 0),
      lastActiveAtEpochMs: at(14, 20),
      activeMinutes: 20,
      usage: { totalTokens: 9_000 },
    }),
    { minutesOfDayFromEpoch: toMin },
  );
  const doneMd = donePort.snapshot(donePath)!;
  assert.match(doneMd, /^- DONE 已确认任务 \^d1$/m);
  assert.ok(doneMd.includes("· 9k tok · [Claude](agent-deck://session/claude/done-sess)"));
});

test("sortSessionsParentFirst places parents before children and keeps unrelated sessions stable", () => {
  const parent = makeSession({ sessionId: "p", title: "P", status: "running" });
  const child = makeSession({ sessionId: "c", title: "C", status: "running", parentSessionId: "p" });
  const grandchild = makeSession({ sessionId: "g", title: "G", status: "running", parentSessionId: "c" });
  const other = makeSession({ sessionId: "o", title: "O", status: "running" });

  const ordered = sortSessionsParentFirst([grandchild, child, other, parent]);
  assert.deepEqual(
    ordered.map((session) => session.sessionId),
    ["o", "p", "c", "g"],
  );
});

test("Wave 5 R-P2-8: live recordAllRounds auto-logged headers carry the 🤖 marker", async () => {
  const queue = new BlockWriteQueue();
  const session = makeSession({
    sessionId: "scene04-live",
    title: "场景四自动记录",
    status: "running",
    rounds: [{ roundNumber: 1, userPrompt: "p", taskSummary: "进行中", conclusion: "处理中", toolCalls: [] }],
  });

  const livePath = "2026-12-01-live.md";
  const livePort = new MemoryJournalTextPort({ [livePath]: "# 2026-12-01\n### 正在做\n" });
  const liveOutcome = await syncSessionToJournal(queue, livePort, livePath, session, {
    recordAllRounds: true,
    minutesOfDayFromEpoch: toMin,
  });
  assert.equal(liveOutcome.ok, true);
  const liveMarkdown = livePort.snapshot(livePath)!;
  const liveHeader = liveMarkdown.split(/\r?\n/).find((line) => line.startsWith("- DOING"));
  assert.ok(liveHeader, "auto-logger must insert a top-level header");
  assert.match(liveHeader, /^- DOING 10:00 🤖 · @claude 场景四自动记录 \^ad-/);
  const parsed = parseV2ListLine(liveHeader);
  assert.equal(parsed?.isAutoRecorded, true);
  assert.equal(parsed?.status, "DOING");

  const legacyPath = "2026-12-01-legacy.md";
  const legacyPort = new MemoryJournalTextPort({ [legacyPath]: "# 2026-12-01\n### 正在做\n" });
  await syncSessionToJournal(queue, legacyPort, legacyPath, session, {
    minutesOfDayFromEpoch: toMin,
  });
  const legacyMarkdown = legacyPort.snapshot(legacyPath)!;
  const legacyHeader = legacyMarkdown.split(/\r?\n/).find((line) => line.startsWith("- DOING"));
  assert.ok(legacyHeader);
  assert.match(legacyHeader, /^- DOING 10:00 · @claude 场景四自动记录 \^ad-/);
  assert.equal(parseV2ListLine(legacyHeader)?.isAutoRecorded, false);
});
