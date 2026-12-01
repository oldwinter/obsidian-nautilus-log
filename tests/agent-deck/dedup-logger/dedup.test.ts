import assert from "node:assert/strict";
import test from "node:test";

import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";
import {
  deduplicateCollectedSessions,
  normalizePromptFingerprint,
  normalizeWorkspacePath,
} from "../../../src/core/dedup.ts";

function makeSession(
  partial: Partial<CollectedSession> & Pick<CollectedSession, "sessionId" | "provider" | "title">,
): CollectedSession {
  const base = 1_760_000_000_000;
  return {
    status: "completed",
    startedAtEpochMs: base,
    lastActiveAtEpochMs: base + 20 * 60_000,
    activeMinutes: 20,
    usage: {},
    rounds: [],
    toolCalls: [],
    ...partial,
  };
}

test("dedup collapses T3 Code, Cindy, and Orca container shells onto native sessions without double-counting tokens or duration", () => {
  assert.equal(normalizeWorkspacePath("C:\\Users\\Dev\\Repo\\"), "c:/users/dev/repo");
  assert.equal(normalizePromptFingerprint("  Build   Wave 2  "), "build wave 2");

  const t0 = 1_760_000_000_000;
  const claudeNative = makeSession({
    sessionId: "claude-uuid-1",
    provider: "claude",
    title: "Implement Agent Deck",
    workspacePath: "/repo/spiral",
    firstPrompt: "Implement Agent Deck collectors",
    startedAtEpochMs: t0,
    lastActiveAtEpochMs: t0 + 30 * 60_000,
    activeMinutes: 30,
    usage: { inputTokens: 20_000, outputTokens: 5_000, totalTokens: 25_000 },
  });
  const claudeSubagent = makeSession({
    sessionId: "claude-uuid-1:sub:1",
    parentSessionId: "claude-uuid-1",
    provider: "claude",
    title: "Verify edge cases",
    workspacePath: "/repo/spiral",
    startedAtEpochMs: t0 + 5 * 60_000,
    lastActiveAtEpochMs: t0 + 15 * 60_000,
    activeMinutes: 10,
    usage: { totalTokens: 4_000 },
  });
  // Exact nativeSessionId match from T3 Code container
  const t3Container = makeSession({
    sessionId: "t3-wrapper-1",
    nativeSessionId: "claude-uuid-1",
    provider: "t3-code",
    isContainerAggregator: true,
    title: "T3: Implement Agent Deck",
    workspacePath: "/repo/spiral",
    startedAtEpochMs: t0,
    lastActiveAtEpochMs: t0 + 30 * 60_000,
    activeMinutes: 30,
    usage: { totalTokens: 25_000 },
  });

  // Fuzzy match (cwd + overlapping time + firstPrompt) from Cindy container onto Codex native
  const codexNative = makeSession({
    sessionId: "codex-99",
    provider: "codex",
    title: "Write release audit",
    workspacePath: "/repo/spiral/",
    firstPrompt: "Audit release scripts for deterministic hashes",
    startedAtEpochMs: t0 + 40 * 60_000,
    lastActiveAtEpochMs: t0 + 60 * 60_000,
    activeMinutes: 20,
    usage: { totalTokens: 18_000 },
  });
  const cindyContainer = makeSession({
    sessionId: "cindy-row-7",
    provider: "cindy",
    isContainerAggregator: true,
    title: "Audit release scripts",
    workspacePath: "/repo/spiral",
    firstPrompt: "audit   release scripts for deterministic hashes",
    startedAtEpochMs: t0 + 41 * 60_000,
    lastActiveAtEpochMs: t0 + 61 * 60_000,
    activeMinutes: 20,
    usage: { totalTokens: 18_000 },
  });

  // Standalone unmatched Orca container session must be preserved!
  const orcaStandalone = makeSession({
    sessionId: "orca-only-1",
    provider: "orca",
    isContainerAggregator: true,
    title: "Standalone Orca Orchestrator",
    workspacePath: "/repo/other",
    firstPrompt: "Coordinate multi-agent run",
    startedAtEpochMs: t0 + 90 * 60_000,
    lastActiveAtEpochMs: t0 + 100 * 60_000,
    activeMinutes: 10,
    usage: { totalTokens: 3_000 },
  });

  const result = deduplicateCollectedSessions([
    claudeNative,
    claudeSubagent,
    t3Container,
    codexNative,
    cindyContainer,
    orcaStandalone,
  ]);

  assert.equal(result.deduplicatedCount, 2);
  assert.equal(result.sessions.length, 4);

  const mergedClaude = result.sessions.find((s) => s.sessionId === "claude-uuid-1")!;
  assert.equal(mergedClaude.hostedBy, "t3-code");
  assert.equal(mergedClaude.containerSessionId, "t3-wrapper-1");
  assert.equal(mergedClaude.subsessionCount, 1);
  assert.equal(mergedClaude.usage.totalTokens, 25_000); // NOT 50_000!

  const mergedCodex = result.sessions.find((s) => s.sessionId === "codex-99")!;
  assert.equal(mergedCodex.hostedBy, "cindy");
  assert.equal(mergedCodex.usage.totalTokens, 18_000); // NOT 36_000!

  const keptOrca = result.sessions.find((s) => s.sessionId === "orca-only-1");
  assert.ok(keptOrca);

  const totalTokens = result.sessions.reduce((sum, s) => sum + (s.usage.totalTokens ?? 0), 0);
  assert.equal(totalTokens, 50_000); // 25k + 4k + 18k + 3k (zero double-counting!)
});
