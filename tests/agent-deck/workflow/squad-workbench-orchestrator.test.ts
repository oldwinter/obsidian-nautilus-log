import assert from "node:assert/strict";
import test from "node:test";

import { AcpDispatcher } from "../../../src/agent-deck/dispatch/acp-dispatcher.ts";
import {
  MAX_STEWARD_FOLLOWUP_ROUNDS,
  SquadOrchestrator,
} from "../../../src/agent-deck/dispatch/squad-orchestrator.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import {
  assignReadySquadRoles,
  detectBatchConflicts,
  getSquadPreset,
  parseCopilotSquadPlanJson,
  splitGoalBySquadTemplate,
  SQUAD_PRESETS,
  staggerConflictingSubtasks,
  type ProviderReadiness,
} from "../../../src/core/squad-planner.ts";
import {
  mountWorkbenchModalContent,
  type WorkbenchDispatchSubmission,
} from "../../../src/ui/deck/workbench-modal.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";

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
  title = "";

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

test("All 5 squad presets, readiness-aware casting, conflict detection/staggering, and broken Copilot JSON repair", () => {
  assert.equal(SQUAD_PRESETS.length, 5);
  assert.deepEqual(
    SQUAD_PRESETS.map((p) => p.id),
    ["fullstack", "debug-refactor", "research-docs", "deep-report", "deep-writing"],
  );

  // codex is rate-limited, antigravity is uninstalled -> healthy claude & deepseek-harness fill in
  const readiness: ProviderReadiness[] = [
    { provider: "codex", installed: true, rateLimited: true },
    { provider: "antigravity", installed: false },
    { provider: "claude", installed: true },
    { provider: "deepseek-harness", installed: true },
  ];
  const assigned = assignReadySquadRoles(getSquadPreset("fullstack"), readiness);
  assert.ok(assigned.roles.every((r) => r.provider !== "codex" && r.provider !== "antigravity"));
  assert.equal(assigned.stewardProvider, "claude");

  // Conflict detection & one-click stagger
  const colliding = [
    { id: "a", title: "Task A", roleId: "r1", provider: "claude" as const, batch: 1 as const, touchPaths: ["src/core/"] },
    { id: "b", title: "Task B", roleId: "r2", provider: "codex" as const, batch: 1 as const, touchPaths: ["src/core/parser.ts"] },
    { id: "c", title: "Task C", roleId: "r3", provider: "gemini-cli" as const, batch: 1 as const, touchPaths: ["tests/"] },
  ];
  const conflicts = detectBatchConflicts(colliding);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.taskAId, "a");
  assert.equal(conflicts[0]!.taskBId, "b");

  const staggered = staggerConflictingSubtasks(colliding);
  assert.equal(detectBatchConflicts(staggered).length, 0);
  assert.equal(staggered[0]!.batch, 1);
  assert.equal(staggered[1]!.batch, 2);
  assert.equal(staggered[2]!.batch, 1);

  // Malformed LLM JSON with prose, markdown fence, comment, and trailing comma repairs cleanly
  const noisy = `Here is the plan:\n\`\`\`json\n{\n  // split tasks\n  "subtasks": [\n    {"title": "Implement parser", "agent": "codex", "batch": 1, "files": ["src/core/"],},\n    {"title": "Write tests", "agent": "claude", "batch": 2, "files": ["tests/"],},\n  ],\n}\n\`\`\``;
  const parsed = parseCopilotSquadPlanJson(noisy, "claude");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.repaired, true);
  assert.equal(parsed.subtasks.length, 2);
  assert.equal(parsed.subtasks[0]!.provider, "codex");
  assert.equal(parsed.subtasks[1]!.batch, 2);
});

test("SquadOrchestrator runs staged waves with handoff, fails over quota errors, bounds Steward follow-ups to <= 2, and leaves zero timers", async () => {
  const port = new MemoryJournalTextPort({ "2026-12-01.md": "# Today\n" });
  const queue = new BlockWriteQueue();

  let stewardCalls = 0;
  const observedPrompts: string[] = [];
  const host = new MemoryHostPort();
  host.setSpawnHandler((cmd, args) => {
    const joined = args.join(" ");
    observedPrompts.push(`${cmd}:${joined}`);

    // Simulate codex hitting HTTP 429 quota limit -> must fail over to claude!
    if (cmd === "codex") {
      return { ok: false, exitCode: 1, stdout: "", stderr: "HTTP 429 rate limit exceeded", timedOut: false };
    }
    // Steward prompts: request follow-up tasks every round to prove the 2-round hard cap!
    if (joined.includes("大管家 Agent")) {
      stewardCalls += 1;
      if (stewardCalls <= 2) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            subtasks: [
              {
                id: `fu-${stewardCalls}`,
                title: `追问补齐项 #${stewardCalls}`,
                provider: "claude",
                batch: 1,
              },
            ],
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { ok: true, exitCode: 0, stdout: "PASS 验收通过", stderr: "", timedOut: false };
    }
    return { ok: true, exitCode: 0, stdout: `DONE(${cmd})`, stderr: "", timedOut: false };
  });

  const dispatcher = new AcpDispatcher({ host, queue, textPort: port });
  const orchestrator = new SquadOrchestrator({
    dispatcher,
    queue,
    textPort: port,
    checkInIntervalMs: 60_000,
  });

  const res = await orchestrator.runSquad({
    projectName: "Spiral Day",
    cwd: "/repo/spiral",
    targetNotePath: "2026-12-01.md",
    goal: "交付 Wave 3 交互闭环",
    permissionMode: "plan",
    stewardEnabled: true,
    stewardProvider: "claude",
    autoFollowUp: true,
    readiness: [
      { provider: "codex", installed: true },
      { provider: "claude", installed: true },
      { provider: "gemini-cli", installed: true },
    ],
    subtasks: [
      { id: "s1", title: "后端分发", roleId: "backend", provider: "codex", batch: 1, touchPaths: ["src/core/"] },
      { id: "s2", title: "前端联动", roleId: "frontend", provider: "claude", batch: 2, touchPaths: ["src/ui/"] },
    ],
  });

  assert.equal(res.completedWaves, 2);
  assert.equal(res.failedCount, 0);
  assert.equal(res.stewardSynthesized, true);
  assert.equal(res.followUpRoundsExecuted, MAX_STEWARD_FOLLOWUP_ROUNDS);
  assert.equal(orchestrator.activeTimerCount, 0);

  // Wave 1 task failed over from codex -> claude!
  const wave1Outcome = res.outcomes.find((o) => o.subtaskId === "s1")!;
  assert.equal(wave1Outcome.failoverFrom, "codex");
  assert.equal(wave1Outcome.provider, "claude");

  // Wave 2 prompt received Wave 1 handoff summary!
  const wave2Prompt = observedPrompts.find((p) => p.includes("前端联动"))!;
  assert.match(wave2Prompt, /上一波次产出摘要/);
  assert.match(wave2Prompt, /\[B1\] 后端分发/);

  // Daily Note received parent + B1/B2 child lines and transitioned passing cards to DONE on Steward PASS
  const note = port.snapshot("2026-12-01.md")!;
  assert.match(note, /\[\[Spiral Day\]\] 交付 Wave 3 交互闭环/);
  assert.match(note, /DONE \[B1\]/);
  assert.match(note, /DONE \[B2\]/);

  orchestrator.dispose();
  dispatcher.dispose();
});

test("WorkbenchModal switches presets, runs Copilot split with JSON repair, staggers conflicts, and submits", async () => {
  const fakeDoc = new FakeDocument();
  const root = fakeDoc.createElement("div");
  const readiness: ProviderReadiness[] = [
    { provider: "claude", installed: true },
    { provider: "codex", installed: true },
  ];

  let submitted: WorkbenchDispatchSubmission | undefined;
  const handle = mountWorkbenchModalContent(root as unknown as HTMLElement, {
    initialProjectName: "Spiral Day",
    initialTargetNotePath: "2026-12-01.md",
    readiness,
    onCopilotPlan: async () =>
      `\`\`\`json\n{"subtasks":[{"id":"c1","title":"A","provider":"claude","batch":1,"touchPaths":["src/a.ts"]},{"id":"c2","title":"B","provider":"codex","batch":1,"touchPaths":["src/a.ts"]}]}\n\`\`\``,
    onDispatchSquad: (sub) => {
      submitted = sub;
    },
  });

  // Switch preset to deep-report
  root.findAll((n) => n.dataset.presetId === "deep-report")[0]!.dispatch("click");
  assert.equal(splitGoalBySquadTemplate("Test", "deep-report", readiness).length, 3);

  // Trigger AI Copilot split (returns colliding Batch 1 tasks -> conflict warning renders!)
  root.findAll((n) => n.dataset.workbenchAction === "copilot-split")[0]!.dispatch("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(root.findAll((n) => n.dataset.conflictCount === "1").length, 1);

  // Click one-click stagger -> conflict disappears!
  root.findAll((n) => n.dataset.workbenchAction === "stagger")[0]!.dispatch("click");
  assert.equal(root.findAll((n) => n.dataset.conflictCount !== undefined).length, 0);

  // Dispatch all
  root.findAll((n) => n.dataset.workbenchAction === "dispatch-all")[0]!.dispatch("click");
  assert.ok(submitted);
  assert.equal(submitted.subtasks.length, 2);
  assert.equal(submitted.subtasks[0]!.batch, 1);
  assert.equal(submitted.subtasks[1]!.batch, 2);
  handle.destroy();
});
