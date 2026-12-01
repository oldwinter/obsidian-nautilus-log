import assert from "node:assert/strict";
import test from "node:test";

import { antigravityCollector } from "../../../src/agent-deck/collectors/providers/intl-providers.ts";
import {
  extractTextContent,
  sanitizeSessionTitle,
} from "../../../src/agent-deck/collectors/providers/provider-helpers.ts";
import { buildPromptDraftPath } from "../../../src/agent-deck/dispatch/prompt-draft.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime.ts";
import {
  sanitizeLinkTitle,
  selectPassiveSessionsForSync,
  syncSessionToJournal,
} from "../../../src/agent-deck/runtime/auto-logger.ts";
import { buildCollaborationDashboard } from "../../../src/core/dashboard-metrics.ts";
import { deduplicateCollectedSessions, type DeduplicatedSession } from "../../../src/core/dedup.ts";
import {
  parseSessionLinkChild,
  parseStructuredRoundChild,
} from "../../../src/core/grammar-v2.ts";
import { computeHourlyConcurrencyBuckets } from "../../../src/core/metrics.ts";
import { mapToExtendedDayMinute, resolveDayCutoffConfig } from "../../../src/core/spiral-v2.ts";
import { V2SettingsStore } from "../../../src/runtime/v2-settings.ts";
import { buildSessionTree, mountAgentDeckSurface } from "../../../src/ui/deck/deck-view.ts";
import { renderSecurityAuditMarkdown } from "../../../src/ui/security/security-replay.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";
import {
  extractInnerTrackSpansFromJournal,
  parseJournalDocument,
} from "../../../src/workspace/journal-parser.ts";
import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";

class FakeDomNode {
  readonly tagName: string;
  readonly children: FakeDomNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  type = "";
  value = "";
  placeholder = "";
  title = "";
  disabled = false;
  classList = {
    add: () => undefined,
    remove: () => undefined,
    toggle: () => undefined,
    contains: () => false,
  };

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  append(...nodes: (FakeDomNode | string)[]): void {
    for (const n of nodes) {
      if (typeof n !== "string") this.children.push(n);
    }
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

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  setAttribute(): void {}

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

function makeSession(overrides: Partial<CollectedSession> = {}): CollectedSession {
  const now = new Date(2026, 3, 12, 14, 0, 0).getTime();
  return Object.freeze({
    sessionId: "sess-1",
    provider: "claude",
    title: "Synthetic Session",
    projectName: "alpha",
    workspacePath: "/repo/alpha",
    status: "completed",
    startedAtEpochMs: now,
    lastActiveAtEpochMs: now + 30 * 60_000,
    activeMinutes: 30,
    usage: Object.freeze({ totalTokens: 1_000 }),
    rounds: Object.freeze([]),
    toolCalls: Object.freeze([]),
    sourcePath: "/mock/sess-1.jsonl",
    ...overrides,
  });
}

function makeDedup(overrides: Partial<DeduplicatedSession> = {}): DeduplicatedSession {
  const base = makeSession(overrides);
  return Object.freeze({
    ...base,
    subsessionCount: overrides.subsessionCount ?? 0,
    mergedSourceSessionIds: overrides.mergedSourceSessionIds ?? Object.freeze([base.sessionId]),
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Group 2 (P0-2, P1-6, 1B B2): Auto-Logger & Passive Sync Safety
// ---------------------------------------------------------------------------

test("Group 2 P0-2 & P1-6: title/round sanitization, ] in links, #100+ rounds, idempotent sync, multi-provider round isolation, and backlog cap", async () => {
  // 1. parseSessionLinkChild handles `]` inside title
  const linkParsed = parseSessionLinkChild(
    "  - 🔗 [claude: [Tag] Fix [parser]](agent-deck://session/claude/s-100)",
    1,
  );
  assert.ok(linkParsed);
  assert.equal(linkParsed.provider, "claude");
  assert.equal(linkParsed.sessionId, "s-100");
  assert.equal(linkParsed.label, "claude: [Tag] Fix [parser]");

  // 2. Round numbers > 99 (`#100`, `#1234`)
  const round100 = parseStructuredRoundChild("  - #100 **任务**：回归测试；**结论**：通过 20k", 2);
  assert.ok(round100);
  assert.equal(round100.roundNumber, 100);
  const round1234 = parseStructuredRoundChild("  - #1234 **任务**：长会话；**结论**：正常", 3);
  assert.equal(round1234?.roundNumber, 1234);

  // 3. sanitizeSessionTitle & sanitizeLinkTitle strip wrappers/preambles & newlines
  const rawDirtyTitle =
    "<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\nYou are working inside Orca worker\n=== TASK ===\n[Orca: ctx] <USER_REQUEST>Fix [bug]\nnow</USER_REQUEST>";
  assert.equal(sanitizeSessionTitle(rawDirtyTitle), "Fix [bug] now");
  assert.equal(sanitizeLinkTitle(rawDirtyTitle), "Fix (bug) now");

  // 4. Antigravity thinking blocks are NEVER promoted to round text
  const agyNow = new Date(2026, 3, 12, 10, 5, 0).getTime();
  const agyHost = new MemoryHostPort({ homedir: "/Users/dev", defaultMtimeMs: agyNow });
  agyHost.setFile(
    "/Users/dev/.gemini/antigravity-cli/brain/conv-think/.system_generated/logs/transcript.jsonl",
    [
      JSON.stringify({ type: "USER_INPUT", timestamp: agyNow - 120_000, content: "<USER_REQUEST>Check auth</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", timestamp: agyNow - 90_000, thinking: "SECRET INTERNAL REASONING" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", timestamp: agyNow - 60_000, thinking: "More reasoning", response: "Clean public answer" }),
    ].join("\n") + "\n",
    agyNow,
  );
  const agyScan = await antigravityCollector.scan(agyHost, { nowEpochMs: agyNow });
  assert.equal(agyScan.sessions.length, 1);
  assert.equal(agyScan.sessions[0]!.title, "Check auth");
  assert.equal(
    agyScan.sessions[0]!.rounds.some((r) => r.conclusion.includes("SECRET INTERNAL REASONING")),
    false,
    "Thinking-only PLANNER_RESPONSE must never leak into round conclusions",
  );
  assert.ok(agyScan.sessions[0]!.rounds.some((r) => r.conclusion.includes("Clean public answer")));
  assert.equal(
    extractTextContent([
      { type: "thinking", text: "hidden thought" },
      { type: "reasoning", text: "hidden reasoning" },
      { type: "text", text: "visible text" },
    ]),
    "visible text",
  );

  // 5. Multiline taskSummary/conclusion sanitized & idempotent across 3 repeated syncs (zero round duplication)
  const start = new Date(2026, 3, 12, 10, 0, 0).getTime();
  const sClaude = makeDedup({
    sessionId: "s-cl",
    provider: "claude",
    title: "[Orca: run] Fix [A]\nLine2",
    startedAtEpochMs: start,
    lastActiveAtEpochMs: start + 20 * 60_000,
    rounds: Object.freeze([
      Object.freeze({
        roundNumber: 1,
        userPrompt: "Step 1\n- INJECTED TOP LEVEL",
        taskSummary: "Step 1\n- INJECTED TOP LEVEL",
        conclusion: "Done\n- ALSO INJECTED",
        toolCalls: Object.freeze([]),
      }),
      Object.freeze({
        roundNumber: 1,
        userPrompt: "Step 1 refined",
        taskSummary: "Step 1 refined",
        conclusion: "Done refined",
        toolCalls: Object.freeze([]),
      }),
    ]),
  });

  const queue = new BlockWriteQueue();
  const port = new MemoryJournalTextPort({ "2026-04-12.md": "" });
  for (let i = 0; i < 3; i += 1) {
    await syncSessionToJournal(queue, port, "2026-04-12.md", sClaude, {
      verbosity: "concise",
      maxInlineReplyChars: 500,
    });
  }
  const md = port.snapshot("2026-04-12.md")!;
  assert.equal(md.includes("\n- INJECTED TOP LEVEL"), false, "Multiline round must never inject top-level bullets");
  assert.equal(md.includes("\n- ALSO INJECTED"), false);
  const claudeRounds = md.split("\n").filter((l) => /①/.test(l));
  assert.equal(claudeRounds.length, 1, "Repeated sync must NEVER duplicate round ①");

  // 6. P1-6: Sibling provider round #1 on the same task must NEVER collide with Claude round #1
  const sCodex = makeDedup({
    sessionId: "s-cx",
    provider: "codex",
    title: "Codex Helper",
    startedAtEpochMs: start + 5 * 60_000,
    lastActiveAtEpochMs: start + 25 * 60_000,
    rounds: Object.freeze([
      Object.freeze({
        roundNumber: 1,
        userPrompt: "Write tests",
        taskSummary: "Write tests",
        conclusion: "Tests green",
        toolCalls: Object.freeze([]),
      }),
    ]),
  });
  const taskLines = md.split("\n");
  const claudeTaskIdx = taskLines.findIndex((l) => l.includes("^ad-"));
  taskLines.splice(claudeTaskIdx + 1, 0, "  - 🔗 [codex: Codex Helper](agent-deck://session/codex/s-cx)");
  await port.write("2026-04-12.md", md, taskLines.join("\n"));

  await syncSessionToJournal(queue, port, "2026-04-12.md", sCodex, {
    verbosity: "concise",
    maxInlineReplyChars: 500,
  });
  await syncSessionToJournal(queue, port, "2026-04-12.md", sClaude, {
    verbosity: "concise",
    maxInlineReplyChars: 500,
  });
  const dualAfter = port.snapshot("2026-04-12.md")!;
  assert.match(dualAfter, /\[Claude\].*Step 1 refined/);
  assert.match(dualAfter, /\[Codex\].*Write tests/);

  // 7. selectPassiveSessionsForSync prevents historical backlog dump & respects cap
  const dayStart = new Date(2026, 3, 12, 0, 0, 0).getTime();
  const dayEnd = new Date(2026, 3, 13, 0, 0, 0).getTime();
  const enabledAt = new Date(2026, 3, 12, 12, 0, 0).getTime();
  const pool: DeduplicatedSession[] = [
    makeDedup({ sessionId: "old-1", startedAtEpochMs: dayStart - 3600_000, lastActiveAtEpochMs: dayStart - 1000 }),
    makeDedup({ sessionId: "early-done", status: "completed", startedAtEpochMs: dayStart + 3600_000, lastActiveAtEpochMs: enabledAt - 600_000 }),
    makeDedup({ sessionId: "bound-1", status: "completed", startedAtEpochMs: dayStart + 3600_000, lastActiveAtEpochMs: enabledAt - 600_000 }),
    makeDedup({ sessionId: "running-1", status: "running", startedAtEpochMs: enabledAt - 60_000, lastActiveAtEpochMs: enabledAt + 10_000 }),
    ...Array.from({ length: 15 }, (_, idx) =>
      makeDedup({
        sessionId: `post-${idx}`,
        status: "completed",
        startedAtEpochMs: enabledAt + (idx + 1) * 1000,
        lastActiveAtEpochMs: enabledAt + (idx + 1) * 2000,
      }),
    ),
  ];
  const selected = selectPassiveSessionsForSync(pool, {
    nowEpochMs: enabledAt + 60_000,
    dayWindowStartMs: dayStart,
    dayWindowEndMs: dayEnd,
    sinceToggleEpochMs: enabledAt,
    existingBoundSessionIds: new Set(["bound-1"]),
    maxSessionsPerPass: 10,
  });
  assert.equal(selected.length, 10, "Cap must bound passive sync pass to <= 10 sessions");
  assert.ok(selected.some((s) => s.sessionId === "bound-1"));
  assert.ok(selected.some((s) => s.sessionId === "running-1"));
  assert.equal(selected.some((s) => s.sessionId === "old-1"), false);
  assert.equal(selected.some((s) => s.sessionId === "early-done"), false);

  // 8. Passive toggle button has in-flight lock preventing duplicate concurrent triggers
  const host = new MemoryHostPort({ homedir: "/Users/dev" });
  const settingsStore = new V2SettingsStore({ passiveAutoLogEnabled: false });
  const runtime = new AgentDeckRuntime({ host, getSettings: () => settingsStore.settings });
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  let toggleCalls = 0;
  let releaseToggle: (() => void) | undefined;
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    onOrganizeLayout: () => undefined,
    onArchiveCompleted: () => undefined,
    onJumpToDoing: () => undefined,
    onSelectSession: () => undefined,
    onOpenWorkspaceFolder: () => undefined,
    onTogglePrimaryAgent: () => undefined,
    onAddCustomAcp: () => undefined,
    onTogglePassiveAutoLog: async () => {
      toggleCalls += 1;
      await new Promise<void>((resolve) => {
        releaseToggle = resolve;
      });
    },
    onSelectHistoryDate: () => undefined,
  });
  const toggleBtn = root.findAll((n) => n.dataset.passiveToggle !== undefined)[0]!;
  toggleBtn.dispatch("click");
  toggleBtn.dispatch("click");
  assert.equal(toggleCalls, 1, "Double-clicking passive toggle while in-flight must only trigger once");
  releaseToggle?.();
  await new Promise((r) => setTimeout(r, 0));
  surface.destroy();
  runtime.dispose();
  settingsStore.dispose();
});

// ---------------------------------------------------------------------------
// Group 4 (P0-4, P0-5, P1-1, P1-12, P1-13, P2-2): Time, Midnight & Dashboard
// ---------------------------------------------------------------------------

test("Group 4 P0-4/P0-5/P1-1/P1-12/P1-13/P2-2: mapToExtendedDayMinute, wall-clock hourly buckets, cross-midnight drilldown, and local timestamps", () => {
  // 1. mapToExtendedDayMinute: standard (cutoffHour=5, endHour=24) & night-owl (cutoffHour=4, startHour=11, endHour=28)
  const stdCfg = resolveDayCutoffConfig("standard", { startHour: 6, endHour: 24, cutoffHour: 5 });
  assert.equal(mapToExtendedDayMinute(30, stdCfg), 1470, "00:30 with cutoffHour=5 must extend to 1470 even when endHour=24");
  assert.equal(mapToExtendedDayMinute(390, stdCfg), 390, "06:30 stays 390");

  const owlCfg = resolveDayCutoffConfig("night-owl");
  assert.equal(mapToExtendedDayMinute(480, owlCfg), 480, "08:00 in night-owl must NOT be silently clamped up to 660 (11:00)");
  assert.equal(mapToExtendedDayMinute(90, owlCfg), 1530, "01:30 in night-owl extends to 1530");

  // 2. computeHourlyConcurrencyBuckets & buildCollaborationDashboard report real local wall-clock hour (14, NOT 10) when dayCutoffHour=4
  const apr12Cutoff4 = new Date(2026, 3, 12, 4, 0, 0).getTime();
  const apr13Cutoff4 = new Date(2026, 3, 13, 4, 0, 0).getTime();
  const s14Start = new Date(2026, 3, 12, 14, 0, 0).getTime();
  const s14End = new Date(2026, 3, 12, 15, 0, 0).getTime();
  const s14 = makeDedup({
    sessionId: "s-14",
    startedAtEpochMs: s14Start,
    lastActiveAtEpochMs: s14End,
    activeMinutes: 60,
    intervals: Object.freeze([{ startMs: s14Start, endMs: s14End }]),
  });

  const buckets = computeHourlyConcurrencyBuckets([s14], apr12Cutoff4, apr13Cutoff4);
  assert.equal(buckets[14]!.activeMinutes, 60, "14:00-15:00 local must land in hour 14 even with cutoffHour=4");
  assert.equal(buckets[10]!.activeMinutes, 0, "Must NOT be shifted by -cutoffHour into hour 10");

  const dash = buildCollaborationDashboard([s14], {
    nowEpochMs: new Date(2026, 3, 12, 16, 0, 0).getTime(),
    preset: "custom",
    customStartDate: "2026-04-12",
    customEndDate: "2026-04-12",
    dayCutoffHour: 4,
  });
  assert.equal(dash.rhythm.peakHour, 14);
  assert.equal(dash.rhythm.hourlyBuckets[14]!.activeMinutes, 60);

  // 3. Cross-midnight project drilldown (Apr 11 23:30 -> Apr 12 01:30 queried for Apr 12) emits ONLY Apr 12 with 90m / 900 tok
  const crossStart = new Date(2026, 3, 11, 23, 30, 0).getTime();
  const crossEnd = new Date(2026, 3, 12, 1, 30, 0).getTime();
  const crossSess = makeDedup({
    sessionId: "s-cross",
    projectName: "proj-x",
    startedAtEpochMs: crossStart,
    lastActiveAtEpochMs: crossEnd,
    activeMinutes: 120,
    intervals: Object.freeze([{ startMs: crossStart, endMs: crossEnd }]),
    usage: Object.freeze({ totalTokens: 1_200 }),
  });
  const drillDash = buildCollaborationDashboard([crossSess], {
    nowEpochMs: new Date(2026, 3, 12, 12, 0, 0).getTime(),
    preset: "custom",
    customStartDate: "2026-04-12",
    customEndDate: "2026-04-12",
    dayCutoffHour: 0,
  });
  const projX = drillDash.projects.find((p) => p.projectName === "proj-x")!;
  assert.ok(projX);
  assert.equal(projX.dayGroups.length, 1, "Must NOT emit out-of-range 2026-04-11 ghost day");
  assert.equal(projX.dayGroups[0]!.dateKey, "2026-04-12");
  assert.equal(projX.dayGroups[0]!.activeMinutes, 90);
  assert.equal(projX.dayGroups[0]!.tokens, 900);

  // 4. Cross-midnight fixed event & night-owl timing block parsing
  const nightMd = [
    "- TODO 23:30-00:30 Late deploy",
    "- DONE @claude Night fix",
    "  - ⏱ 00:30–01:15 · 共 45m",
  ].join("\n");
  const parsedNight = parseJournalDocument("2026-04-12.md", nightMd);
  assert.equal(parsedNight.fixedEvents.length, 1);
  assert.equal(parsedNight.fixedEvents[0]!.startMinutes, 23 * 60 + 30);
  assert.equal(parsedNight.fixedEvents[0]!.endMinutes, 24 * 60 + 30);

  const spans = extractInnerTrackSpansFromJournal(parsedNight, 5);
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.startMinutes, 24 * 60 + 30);
  assert.equal(spans[0]!.endMinutes, 25 * 60 + 15);

  // 6. Local timestamps in security-replay.ts & prompt-draft.ts match local Date components
  const tsLocal = new Date(2026, 3, 12, 0, 15, 0).getTime();
  const draftPath = buildPromptDraftPath("My Task", undefined, tsLocal);
  assert.match(draftPath, /2026-04-12T00-15/);
  const replayMd = renderSecurityAuditMarkdown({
    generatedAtEpochMs: tsLocal,
    windowDays: 7,
    scannedSessions: 1,
    replayedToolCalls: 1,
    flaggedFindings: [
      {
        ruleId: "destructive-cmd",
        category: "Destructive command",
        severity: "high",
        provider: "claude",
        sessionId: "s1",
        redactedSnippet: "rm -rf /tmp/x",
        timestampEpochMs: tsLocal,
        allowlisted: false,
      },
    ],
    allowlistedCount: 0,
    denoisedCount: 0,
    countsBySeverity: { high: 1, medium: 0, low: 0 },
    countsByCategory: [],
  });
  assert.ok(replayMd.includes("2026-04-12 00:15"), "Security replay timestamp must use local wall-clock time");
});

// ---------------------------------------------------------------------------
// Group 7 (P2-6, P1-18): Dedup Subsession Counting & Safe Session Tree
// ---------------------------------------------------------------------------

test("Group 7 P2-6 & P1-18: dedup counts subsessions across mergedSourceSessionIds and buildSessionTree handles duplicate IDs, self-parents, and cycles", () => {
  const t = new Date(2026, 3, 12, 10, 0, 0).getTime();
  const nativeParent = makeSession({
    sessionId: "native-1",
    provider: "claude",
    startedAtEpochMs: t,
    lastActiveAtEpochMs: t + 10 * 60_000,
  });
  const containerParent = makeSession({
    sessionId: "orca-wrap-1",
    provider: "orca",
    nativeSessionId: "native-1",
    isContainerAggregator: true,
    startedAtEpochMs: t,
    lastActiveAtEpochMs: t + 10 * 60_000,
  });
  const childOfNative = makeSession({
    sessionId: "sub-native",
    provider: "claude",
    parentSessionId: "native-1",
    startedAtEpochMs: t + 1_000,
    lastActiveAtEpochMs: t + 5 * 60_000,
  });
  const childOfContainer = makeSession({
    sessionId: "sub-container",
    provider: "claude",
    parentSessionId: "orca-wrap-1",
    startedAtEpochMs: t + 2_000,
    lastActiveAtEpochMs: t + 6 * 60_000,
  });

  const dedup = deduplicateCollectedSessions([
    nativeParent,
    containerParent,
    childOfNative,
    childOfContainer,
  ]);
  const mergedParent = dedup.sessions.find((s) => s.sessionId === "native-1")!;
  assert.ok(mergedParent);
  assert.equal(
    mergedParent.subsessionCount,
    2,
    "subsessionCount must sum children of both native sessionId and merged container sessionId",
  );

  // buildSessionTree: duplicate sessionId across providers + self-parent + pure cycle A <-> B
  const treeInput: DeduplicatedSession[] = [
    makeDedup({ provider: "claude", sessionId: "shared-id", title: "Claude Shared" }),
    makeDedup({ provider: "codex", sessionId: "shared-id", title: "Codex Shared" }),
    makeDedup({ provider: "claude", sessionId: "self-loop", parentSessionId: "self-loop", title: "Self" }),
    makeDedup({ provider: "codex", sessionId: "cyc-a", parentSessionId: "cyc-b", title: "Cycle A" }),
    makeDedup({ provider: "codex", sessionId: "cyc-b", parentSessionId: "cyc-a", title: "Cycle B" }),
  ];

  const tree = buildSessionTree(treeInput);
  assert.equal(tree.length, 5, "Zero sessions may be dropped and zero stack overflow on cycles/self-parents");
  assert.ok(tree.some((n) => n.session.provider === "claude" && n.session.sessionId === "shared-id"));
  assert.ok(tree.some((n) => n.session.provider === "codex" && n.session.sessionId === "shared-id"));
  assert.ok(tree.some((n) => n.session.sessionId === "self-loop" && n.depth === 0));
  assert.ok(tree.some((n) => n.session.sessionId === "cyc-a"));
  assert.ok(tree.some((n) => n.session.sessionId === "cyc-b"));
});
