import assert from "node:assert/strict";
import test from "node:test";

import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { DEFAULT_V2_SETTINGS } from "../../../src/runtime/v2-settings.ts";

const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
const now = dayStart + 12 * 3_600_000;
const at = (hour: number, minute: number) => dayStart + (hour * 60 + minute) * 60_000;

test("AgentDeckRuntime exposes fourteenDayHistory and swimlaneTracks with totalCalls/totalPrompts day metrics", async () => {
  const home = "/Users/dev";
  const host = new MemoryHostPort({ homedir: home, defaultMtimeMs: now - 60_000 });
  host.setFile(
    `${home}/.claude/projects/spiral/c1.jsonl`,
    [
      JSON.stringify({ type: "summary", sessionId: "c1", summary: "Spiral 任务", cwd: "/repo/spiral" }),
      JSON.stringify({ sessionId: "c1", role: "user", content: "Implement search", timestamp: at(10, 0) }),
      JSON.stringify({
        sessionId: "c1",
        type: "assistant",
        timestamp: at(10, 5),
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Write", input: { file_path: "src/search.ts" } }],
        },
      }),
      JSON.stringify({
        sessionId: "c1",
        type: "assistant",
        timestamp: at(10, 8),
        message: { role: "assistant", content: "Search implemented" },
        usage: { input_tokens: 1_000, output_tokens: 500 },
      }),
    ].join("\n") + "\n",
    at(10, 8),
  );

  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => DEFAULT_V2_SETTINGS,
    now: () => now,
    dayStartEpochMs: (ms) => {
      const d = new Date(ms);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    },
    formatDateKey: (ms) => {
      const d = new Date(ms);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    },
    minutesOfDay: (ms) => {
      const d = new Date(ms);
      return d.getUTCHours() * 60 + d.getUTCMinutes();
    },
    humanBlocks: () => [{ title: "写作", startMinutes: 10 * 60 + 30, endMinutes: 11 * 60 }],
  });

  const snap = await runtime.scanNow();
  assert.equal(snap.allSessions.length, 1);
  assert.equal(snap.dayMetrics.totalCalls, 1);
  assert.equal(snap.dayMetrics.totalPrompts, 1);

  assert.equal(snap.fourteenDayHistory.length, 14);
  const today = snap.fourteenDayHistory[snap.fourteenDayHistory.length - 1]!;
  assert.equal(today.dateKey, "2026-12-01");
  assert.equal(today.sessionCount, 1);
  assert.ok(today.totalMinutes > 0);
  assert.equal(today.byProvider.length, 1);
  assert.equal(today.byProvider[0]!.provider, "claude");
  assert.equal(today.byProvider[0]!.sessionCount, 1);

  assert.ok(snap.swimlaneTracks.some((track) => track.key === "claude"));
  const claudeTrack = snap.swimlaneTracks.find((track) => track.key === "claude")!;
  assert.ok(claudeTrack.segments.length > 0);
  assert.equal(claudeTrack.sessionCount, 1);
  assert.ok(snap.swimlaneTracks.some((track) => track.key === "human" && track.kind === "human"));

  assert.equal(runtime.sessionsForDateKey("2026-12-01").length, 1);
  assert.ok(runtime.innerTrackSpansForDateKey("2026-12-01").length > 0);

  runtime.dispose();
});
