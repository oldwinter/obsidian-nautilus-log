import assert from "node:assert/strict";
import test from "node:test";

import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";
import { IncrementalJsonlCursorStore } from "../../../src/agent-deck/collectors/jsonl-cursor.ts";
import { claudeCollector } from "../../../src/agent-deck/collectors/providers/intl-providers.ts";
import { refreshSessionStatusForNow } from "../../../src/agent-deck/collectors/providers/provider-helpers.ts";
import { AcpDispatcher } from "../../../src/agent-deck/dispatch/acp-dispatcher.ts";
import type { HostReadSliceResult } from "../../../src/agent-deck/host/host-port.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { MenubarBridge } from "../../../src/agent-deck/runtime/menubar-bridge.ts";
import { buildCollaborationDashboard } from "../../../src/core/dashboard-metrics.ts";
import { deduplicateCollectedSessions } from "../../../src/core/dedup.ts";
import { V2SettingsStore } from "../../../src/runtime/v2-settings.ts";
import { BlockWriteQueue, MemoryJournalTextPort } from "../../../src/workspace/block-write-queue.ts";
import {
  clearJournalParseCache,
  parseJournalDocumentCached,
} from "../../../src/workspace/journal-parser.ts";

class CountingMemoryHost extends MemoryHostPort {
  readSliceCalls = 0;
  writeTextAtomicCalls = 0;

  override async readSlice(
    filePath: string,
    offsetBytes: number,
    maxBytes?: number,
  ): Promise<HostReadSliceResult | undefined> {
    this.readSliceCalls += 1;
    return super.readSlice(filePath, offsetBytes, maxBytes);
  }

  override async writeTextAtomic(filePath: string, content: string): Promise<boolean> {
    this.writeTextAtomicCalls += 1;
    return super.writeTextAtomic(filePath, content);
  }
}

test("Wave 3 collector cache: warm poll performs 0 readSlice calls, incremental append folds delta without retaining raw records, and pruneStale evicts expired entries", async () => {
  const baseMs = Date.UTC(2026, 11, 1, 9, 0, 0);
  const filePath = "/home/tester/.claude/projects/demo/session-w3.jsonl";
  const initialLines = [
    JSON.stringify({
      type: "user",
      sessionId: "w3-sess-1",
      timestamp: new Date(baseMs).toISOString(),
      cwd: "/ws/demo",
      message: { role: "user", content: "Implement incremental folding" },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: "w3-sess-1",
      timestamp: new Date(baseMs + 5 * 60_000).toISOString(),
      message: {
        role: "assistant",
        model: "claude-opus-4-6",
        content: "Done with first round.",
        usage: { input_tokens: 1_000, output_tokens: 400 },
      },
    }),
  ].join("\n") + "\n";

  const host = new CountingMemoryHost({
    defaultMtimeMs: baseMs + 5 * 60_000,
    files: { [filePath]: initialLines },
  });
  const store = new IncrementalJsonlCursorStore();

  // 1. Cold scan reads slice once, caches compact accumulator/session, and retains 0 raw JSONL records
  const cold = await claudeCollector.scan(host, {
    nowEpochMs: baseMs + 6 * 60_000,
    sinceEpochMs: baseMs - 86_400_000,
    cursorStore: store,
  });
  assert.equal(cold.sessions.length, 1);
  assert.equal(cold.sessions[0]!.rounds.length, 1);
  assert.equal(cold.sessions[0]!.usage.totalTokens, 1_400);
  assert.equal(host.readSliceCalls, 1);
  assert.equal(store.cachedRecordsFor(filePath).length, 0);

  // 2. Warm unchanged scan hits (mtimeMs, sizeBytes) session cache with 0 readSlice calls
  const warm = await claudeCollector.scan(host, {
    nowEpochMs: baseMs + 7 * 60_000,
    sinceEpochMs: baseMs - 86_400_000,
    cursorStore: store,
  });
  assert.equal(warm.sessions.length, 1);
  assert.equal(warm.sessions[0]!.rounds.length, 1);
  assert.equal(host.readSliceCalls, 1, "Unchanged warm scan must not call readSlice");

  // 3. Incremental append reads ONLY the appended bytes and folds into the existing accumulator
  const appendedLines =
    initialLines
    + [
      JSON.stringify({
        type: "user",
        sessionId: "w3-sess-1",
        timestamp: new Date(baseMs + 10 * 60_000).toISOString(),
        message: { role: "user", content: "Add unit test" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "w3-sess-1",
        timestamp: new Date(baseMs + 12 * 60_000).toISOString(),
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: "Unit test added.",
          usage: { input_tokens: 600, output_tokens: 200 },
        },
      }),
    ].join("\n") + "\n";
  host.setFile(filePath, appendedLines, baseMs + 12 * 60_000);

  const delta = await claudeCollector.scan(host, {
    nowEpochMs: baseMs + 13 * 60_000,
    sinceEpochMs: baseMs - 86_400_000,
    cursorStore: store,
  });
  assert.equal(host.readSliceCalls, 2);
  assert.equal(delta.sessions.length, 1);
  assert.equal(delta.sessions[0]!.rounds.length, 2);
  assert.equal(delta.sessions[0]!.usage.totalTokens, 2_200);
  assert.equal(store.cachedRecordsFor(filePath).length, 0);

  // 4. pruneStale removes expired cursor + session cache entries older than cutoff
  const evicted = store.pruneStale(baseMs + 20 * 60_000);
  assert.equal(evicted, 2);
  assert.equal(store.size, 0);
  assert.equal(store.getSessionEntry(filePath), undefined);
});

test("Wave 3 AcpDispatcher truncates retained stdout/stderr to <= 4096 chars and dispose() clears retained jobs", async () => {
  const host = new MemoryHostPort();
  host.setSpawnHandler(() => ({
    ok: true,
    exitCode: 0,
    stdout: "A".repeat(12_000),
    stderr: "E".repeat(12_000),
    timedOut: false,
  }));

  const dispatcher = new AcpDispatcher({
    host,
    queue: new BlockWriteQueue(),
    textPort: new MemoryJournalTextPort({}),
  });

  const outcome = await dispatcher.dispatch({
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    prompt: "Run synthetic check",
    title: "Synthetic Job",
  });

  assert.equal(outcome.ok, true);
  assert.equal(dispatcher.jobs.length, 1);
  assert.ok((outcome.job.stdout?.length ?? 0) <= 4_096, "Retained stdout must be capped at <= 4096 chars");
  assert.ok((outcome.job.stderr?.length ?? 0) <= 4_096, "Retained stderr must be capped at <= 4096 chars");

  dispatcher.dispose();
  assert.equal(dispatcher.jobs.length, 0, "dispose() must clear retained jobs");
});

test("Wave 3 MenubarBridge deduplicates semantically unchanged state payloads across idle polls", async () => {
  const host = new CountingMemoryHost();
  let nowMs = Date.UTC(2026, 11, 1, 10, 0, 0);
  let vaultName = "SyntheticVault";
  const settingsStore = new V2SettingsStore();
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => settingsStore.settings,
    now: () => nowMs,
  });

  const bridge = new MenubarBridge({
    host,
    runtime,
    getVaultName: () => vaultName,
    isEnabled: () => true,
    now: () => nowMs,
  });

  await bridge.flushNow();
  assert.equal(host.writeTextAtomicCalls, 1);

  // Advance wall clock without changing any semantic state -> 0 redundant disk writes
  nowMs += 30_000;
  await bridge.flushNow();
  assert.equal(host.writeTextAtomicCalls, 1, "Unchanged semantic payload must not rewrite state file");

  // Mutating semantic state triggers a real write
  vaultName = "SyntheticVaultRenamed";
  nowMs += 1_000;
  await bridge.flushNow();
  assert.equal(host.writeTextAtomicCalls, 2, "Semantic state change must write updated snapshot");

  bridge.dispose();
  runtime.dispose();
  settingsStore.dispose();
});

test("Wave 3 parseJournalDocumentCached reuses frozen AST on cache hit and invalidates on text change", () => {
  clearJournalParseCache();
  const md1 = "# 2026-12-01\n- TODO [#A] Build parser cache ^blk-1\n";
  const md2 = "# 2026-12-01\n- DONE [#A] Build parser cache ^blk-1\n";

  const first = parseJournalDocumentCached("Daily/2026-12-01.md", md1);
  const second = parseJournalDocumentCached("Daily/2026-12-01.md", md1);
  assert.equal(first, second, "Identical (path, markdown) must return cached frozen AST");

  const updated = parseJournalDocumentCached("Daily/2026-12-01.md", md2);
  assert.notEqual(updated, first);
  assert.equal(updated.tasks[0]?.status, "DONE");

  clearJournalParseCache();
  const afterClear = parseJournalDocumentCached("Daily/2026-12-01.md", md1);
  assert.notEqual(afterClear, first);
});

test("Wave 3 indexed dedup and dashboard aggregation preserve exact tie-breaking and cross-midnight clipping", () => {
  const t0 = new Date(2026, 11, 1, 23, 30, 0).getTime(); // 23:30 local -> crosses midnight
  const makeSess = (
    partial: Partial<CollectedSession> & Pick<CollectedSession, "sessionId" | "provider">,
  ): CollectedSession =>
    Object.freeze({
      title: "Synthetic Session",
      status: "completed",
      startedAtEpochMs: t0,
      lastActiveAtEpochMs: t0 + 60 * 60_000, // 23:30 - 00:30 next day (60m split 30m/30m)
      activeMinutes: 60,
      usage: Object.freeze({ totalTokens: 10_000 }),
      rounds: Object.freeze([]),
      toolCalls: Object.freeze([]),
      ...partial,
    });

  // Verify Pass 2a picks earliest matching native index when container has both nativeSessionId & sessionUuid
  const nativeEarly = makeSess({
    sessionId: "nat-early",
    provider: "claude",
    sessionUuid: "uuid-shared",
    startedAtEpochMs: t0 - 10_000,
    workspacePath: "/ws/alpha",
    firstPrompt: "Implement distributed cache invalidation cleanly",
  });
  const nativeLate = makeSess({
    sessionId: "nat-late",
    provider: "codex",
    nativeSessionId: "native-ref-2",
    startedAtEpochMs: t0,
    workspacePath: "/ws/alpha",
    firstPrompt: "Fix",
  });
  const containerExact = makeSess({
    sessionId: "orca-1",
    provider: "orca",
    isContainerAggregator: true,
    nativeSessionId: "native-ref-2",
    sessionUuid: "uuid-shared",
  });
  const containerPrefix = makeSess({
    sessionId: "t3-1",
    provider: "t3-code",
    isContainerAggregator: true,
    workspacePath: "/ws/alpha",
    firstPrompt: "Implement distributed cache invalidation",
  });
  const containerShortNoFalseMerge = makeSess({
    sessionId: "cindy-1",
    provider: "cindy",
    isContainerAggregator: true,
    workspacePath: "/ws/alpha",
    firstPrompt: "Fix bug", // < 16 chars & not equal to "Fix" -> must NOT false-merge
  });

  const dedup = deduplicateCollectedSessions([
    nativeEarly,
    nativeLate,
    containerExact,
    containerPrefix,
    containerShortNoFalseMerge,
  ]);
  assert.equal(dedup.deduplicatedCount, 2);
  const earlyMerged = dedup.sessions.find((s) => s.sessionId === "nat-early");
  assert.ok(earlyMerged);
  assert.ok(earlyMerged.mergedSourceSessionIds.includes("orca-1"));
  assert.ok(earlyMerged.mergedSourceSessionIds.includes("t3-1"));
  assert.ok(dedup.sessions.some((s) => s.sessionId === "cindy-1"), "Short non-equal prefix must remain standalone");

  // Verify dashboard cross-midnight 30m/30m clipping & proportional token split across day slots
  const crossMidnight = makeSess({
    sessionId: "cross-1",
    provider: "claude",
    projectName: "Alpha",
    startedAtEpochMs: t0,
    lastActiveAtEpochMs: t0 + 60 * 60_000,
    activeMinutes: 60,
    usage: Object.freeze({ totalTokens: 10_000 }),
  });
  const report = buildCollaborationDashboard([crossMidnight], {
    preset: "7d",
    nowEpochMs: t0 + 2 * 3_600_000, // 01:30 on Dec 2
  });
  assert.equal(report.dedupedActiveMinutes, 60);
  assert.equal(report.totalTokens, 10_000);
  assert.equal(report.activeDays, 2);
  const dec1 = report.heatmap.find((c) => c.dateKey === "2026-12-01");
  const dec2 = report.heatmap.find((c) => c.dateKey === "2026-12-02");
  assert.equal(dec1?.activeMinutes, 30);
  assert.equal(dec1?.totalTokens, 5_000);
  assert.equal(dec2?.activeMinutes, 30);
  assert.equal(dec2?.totalTokens, 5_000);
});

test("Wave 5C (5A P2-2 & P2-3): warm cache matches cold 3m running window and midnight-ending span is never stretched past dayEndMinute", async () => {
  // 5A P2-2: at t=+4m with rawStatus=undefined, cached running session transitions to completed (exact 3m threshold parity)
  const baseMs = new Date(2026, 11, 1, 10, 0, 0).getTime();
  const cachedRunning: CollectedSession = Object.freeze({
    sessionId: "warm-1",
    provider: "claude",
    title: "Warm cache parity",
    status: "running",
    startedAtEpochMs: baseMs - 60_000,
    lastActiveAtEpochMs: baseMs,
    activeMinutes: 1,
    usage: Object.freeze({}),
    rounds: Object.freeze([]),
    toolCalls: Object.freeze([]),
  });
  assert.equal(refreshSessionStatusForNow(cachedRunning, baseMs + 2 * 60_000, undefined).status, "running");
  assert.equal(refreshSessionStatusForNow(cachedRunning, baseMs + 4 * 60_000, undefined).status, "completed");

  // 5A P2-3: custom(endHour=26, cutoff=0) 23:30..00:00 session produces 30m span [1410..1440], NOT 150m [1410..1560]
  const dec1Start = new Date(2026, 11, 1, 23, 30, 0);
  const dec2Zero = new Date(2026, 11, 2, 0, 0, 0);
  const host = new MemoryHostPort({
    defaultMtimeMs: dec2Zero.getTime(),
    files: {
      "/home/tester/.claude/projects/midnight/sess.jsonl": [
        JSON.stringify({ type: "user", timestamp: dec1Start.toISOString(), cwd: "/repo/app", message: { content: "Late check" } }),
        JSON.stringify({ type: "assistant", timestamp: dec2Zero.toISOString(), message: { content: "Done" } }),
      ].join("\n") + "\n",
    },
  });
  const settingsStore = new V2SettingsStore({
    schedulePreset: "custom",
    customStartHour: 8,
    customEndHour: 26,
    dayCutoffHour: 0,
  });
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => settingsStore.settings,
    now: () => new Date(2026, 11, 1, 23, 59, 0).getTime(),
  });
  const snap = await runtime.scanNow();
  assert.equal(snap.innerTrackSpans.length, 1);
  assert.equal(snap.innerTrackSpans[0]!.startMinutes, 1410);
  assert.equal(snap.innerTrackSpans[0]!.endMinutes, 1440);
  runtime.dispose();
  settingsStore.dispose();
});
