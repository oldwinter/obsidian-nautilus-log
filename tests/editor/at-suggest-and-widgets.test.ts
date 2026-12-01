import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";

import { V2JournalCommandRegistry } from "../../src/adapters/commands.ts";
import type { InstalledProviderStatus } from "../../src/agent-deck/collectors/builtin-registry.ts";
import type { DispatchJobRecord } from "../../src/agent-deck/dispatch/acp-dispatcher.ts";
import type { DeduplicatedSession } from "../../src/core/dedup.ts";
import {
  buildAtSuggestCandidates,
  matchAtTrigger,
  normalizeLineOnLeave,
} from "../../src/editor/at-suggest.ts";
import {
  collectInlineDecorationsModel,
  formatAsciiProgressStrip,
} from "../../src/editor/inline-widgets.ts";
import {
  createLineHighlighterExtension,
  highlightLineEffect,
  lineHighlighterField,
  pulseHighlightEditorLine,
} from "../../src/editor/line-highlighter.ts";
import { enKanban } from "../../src/i18n/locales/en/kanban.ts";
import { zhCNKanban } from "../../src/i18n/locales/zh-CN/kanban.ts";
import { enPlanner } from "../../src/i18n/locales/en/planner.ts";
import { zhCNPlanner } from "../../src/i18n/locales/zh-CN/planner.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../src/workspace/block-write-queue.ts";

test("matchAtTrigger detects @ and @agent/model triggers while ignoring inline code and emails", () => {
  assert.deepEqual(matchAtTrigger("- TODO @", 8), { startCh: 7, endCh: 8, query: "" });
  assert.deepEqual(matchAtTrigger("- TODO @claude/op", 17), {
    startCh: 7,
    endCh: 17,
    query: "claude/op",
  });
  assert.equal(matchAtTrigger("- TODO `@claude/op`", 17), undefined);
  assert.equal(matchAtTrigger("email user@example.com", 22), undefined);
});

test("buildAtSuggestCandidates includes curated model presets, prioritizes installed agents, and adds SSH ACP", () => {
  const installed: InstalledProviderStatus[] = [
    {
      catalog: {
        id: "claude",
        slug: "claude",
        displayName: "Claude Code",
        group: "intl",
        isContainerAggregator: false,
        storageHint: "~/.claude/projects",
      },
      installed: true,
      isPrimary: true,
    },
    {
      catalog: {
        id: "codex",
        slug: "codex",
        displayName: "Codex",
        group: "intl",
        isContainerAggregator: false,
        storageHint: "~/.codex/sessions",
      },
      installed: false,
      isPrimary: false,
    },
  ];
  const candidates = buildAtSuggestCandidates(installed, [
    {
      id: "acp:kiro-remote",
      displayName: "Kiro Remote",
      command: "kiro",
      sshHost: "dev@box",
      enabled: true,
    },
  ]);

  assert.ok(candidates.some((c) => c.insertText === "@claude/opus-5-5/high" && c.badge === "推荐"));
  assert.ok(candidates.some((c) => c.insertText === "@claude/sonnet-4-6/medium" && c.badge === "默认"));
  assert.ok(candidates.some((c) => c.insertText === "@codex/gpt-5.3-codex/high"));
  assert.ok(candidates.some((c) => c.insertText === "@antigravity/gemini-3-pro"));
  assert.ok(candidates.some((c) => c.insertText === "@acp:kiro-remote" && c.badge === "SSH ACP"));
  // Installed candidates sort ahead of uninstalled ones
  assert.equal(candidates[0]!.installed, true);

  const filtered = buildAtSuggestCandidates(installed, [], "codex");
  assert.ok(filtered.every((c) => c.insertText.includes("codex") || c.provider === "codex"));
});

test("normalizeLineOnLeave atomically normalizes fuzzy priorities on line blur via BlockWriteQueue", async () => {
  const port = new MemoryJournalTextPort({
    "2026-12-01.md": [
      "## todos:",
      "- todo A Fix parser edge case",
      "- todoa Write release notes",
      "- [ ] B Review PR",
      "- C Clean temp files",
      "- [ ] a quick follow-up",
    ].join("\n"),
  });
  const queue = new BlockWriteQueue();

  assert.equal((await normalizeLineOnLeave(queue, port, "2026-12-01.md", 1, true)).ok, true);
  assert.equal((await normalizeLineOnLeave(queue, port, "2026-12-01.md", 2, true)).ok, true);
  assert.equal((await normalizeLineOnLeave(queue, port, "2026-12-01.md", 3, true)).ok, true);
  assert.equal((await normalizeLineOnLeave(queue, port, "2026-12-01.md", 4, true)).ok, true);
  assert.equal((await normalizeLineOnLeave(queue, port, "2026-12-01.md", 5, true)).ok, true);

  const updated = port.snapshot("2026-12-01.md")!.split("\n");
  assert.equal(updated[1], "- TODO [#A] Fix parser edge case");
  assert.equal(updated[2], "- TODO [#A] Write release notes");
  assert.equal(updated[3], "- [ ] [#B] Review PR");
  assert.equal(updated[4], "- TODO [#C] Clean temp files");
  assert.equal(updated[5], "- [ ] a quick follow-up");
});

test("collectInlineDecorationsModel builds 10-state badges, priority squares, row-end handles, and ASCII progress strips", () => {
  const md = [
    "- TODO [#A] Plan schema",
    "- DELEGATED [#B] @claude Build indexer ^ad-run1",
    "  - 🔗 [Claude: Build indexer](agent-deck://session/claude/sess-run1)",
    "- NEEDOK? @codex Export format? ^ad-wait1",
    "  - ❓ 导出 PDF 还是 HTML？",
    "- 💬 Follow-up comment line",
    "Freeform active paragraph line",
  ].join("\n");

  const activeSessions: DeduplicatedSession[] = [
    {
      sessionId: "sess-run1",
      provider: "claude",
      title: "Build indexer",
      status: "running",
      startedAtEpochMs: 1_000,
      lastActiveAtEpochMs: 61_000,
      activeMinutes: 12,
      usage: { inputTokens: 400_000, outputTokens: 1_000_000, totalTokens: 1_400_000 },
      rounds: [
        {
          roundNumber: 1,
          userPrompt: "Build indexer",
          taskSummary: "扫描 JSONL 游标",
          conclusion: "进行中",
          endedAtEpochMs: 60_000,
          toolCalls: [],
        },
      ],
      toolCalls: [],
      boundBlockId: "ad-run1",
      subsessionCount: 0,
      mergedSourceSessionIds: ["sess-run1"],
    },
  ];
  const jobs: DispatchJobRecord[] = [
    {
      jobId: "job-1",
      sessionId: "sess-run1",
      provider: "claude",
      title: "Build indexer",
      destination: "background",
      permissionMode: "plan",
      state: "running",
      startedAtEpochMs: 1_000,
      blockId: "ad-run1",
    },
  ];

  const models = collectInlineDecorationsModel("2026-12-01.md", md, {
    activeSessions,
    dispatchJobs: jobs,
    activeCursorLine: 6,
  });

  const todoModel = models.find((m) => m.lineNumber === 0)!;
  assert.equal(todoModel.status, "TODO");
  assert.equal(todoModel.priority, "A");
  assert.equal(todoModel.showDispatchHandle, true);

  const delegatedModel = models.find((m) => m.lineNumber === 1)!;
  assert.equal(delegatedModel.status, "DELEGATED");
  assert.equal(delegatedModel.priority, "B");
  assert.ok(delegatedModel.progressStrip);
  assert.match(delegatedModel.progressStrip.text, /\[  ###  \] 在跑/);
  assert.match(delegatedModel.progressStrip.text, /1\.4M/);
  assert.equal(delegatedModel.progressStrip.canCancel, true);
  assert.match(delegatedModel.progressStrip.hoverBreakdown, /输入 400k/);

  const waitModel = models.find((m) => m.lineNumber === 3)!;
  assert.equal(waitModel.status, "NEEDOK?");
  assert.ok(waitModel.progressStrip);
  assert.match(waitModel.progressStrip.text, /\[  \?!   \] 等你回复/);

  const writebackModel = models.find((m) => m.lineNumber === 5)!;
  assert.equal(writebackModel.isWritebackLine, true);
  assert.equal(writebackModel.showDispatchHandle, true);

  const cursorParaModel = models.find((m) => m.lineNumber === 6)!;
  assert.equal(cursorParaModel.showDispatchHandle, true);

  assert.equal(
    formatAsciiProgressStrip("running", "扫描游标", 1_400_000, 2),
    "[  ###  ] 在跑 · 扫描游标   1.4M 🛢🛢",
  );
});

test("lineHighlighterField applies and clears CM6 pulse decoration cleanly", () => {
  let state = EditorState.create({
    doc: "Line 0\nLine 1\nLine 2",
    extensions: [createLineHighlighterExtension()],
  });
  assert.equal(state.field(lineHighlighterField).size, 0);

  state = state.update({ effects: highlightLineEffect.of(1) }).state;
  assert.equal(state.field(lineHighlighterField).size, 1);

  const dispatched: unknown[] = [];
  const dispose = pulseHighlightEditorLine(
    {
      dispatch(tr: unknown) {
        dispatched.push(tr);
      },
    },
    2,
    5_000,
  );
  assert.equal(dispatched.length, 1);
  dispose();
  assert.equal(dispatched.length, 2);

  state = state.update({ effects: highlightLineEffect.of(null) }).state;
  assert.equal(state.field(lineHighlighterField).size, 0);
});

test("kanban & planner i18n catalogs have exact en/zh-CN key parity and V2JournalCommandRegistry registers all 10 commands", () => {
  assert.deepEqual(Object.keys(enKanban).sort(), Object.keys(zhCNKanban).sort());
  assert.deepEqual(Object.keys(enPlanner).sort(), Object.keys(zhCNPlanner).sort());

  const registered = new Map<string, unknown>();
  const plugin = {
    addCommand(cmd: { id: string }) {
      registered.set(cmd.id, cmd);
      return cmd;
    },
    removeCommand(id: string) {
      registered.delete(id);
    },
  };
  const registry = new V2JournalCommandRegistry({
    plugin: plugin as never,
    titles: () => ({
      organizeLayout: "Organize",
      archiveCompletedAi: "Archive",
      togglePomodoro: "Pomo",
      confirmReviewTask: "Confirm",
      openAgentDeck: "Deck",
      scanAgentSessions: "Scan",
      togglePassiveAutoLog: "Passive",
      openWorkbench: "Workbench",
      dispatchActiveTask: "Dispatch",
      toggleFractalKanban: "Kanban",
    }),
    organizeLayout: () => undefined,
    archiveCompletedAi: () => undefined,
    togglePomodoro: () => undefined,
    confirmReviewTask: () => undefined,
    openAgentDeck: () => undefined,
    scanAgentSessions: () => undefined,
    togglePassiveAutoLog: () => undefined,
    openWorkbench: () => undefined,
    dispatchActiveTask: () => undefined,
    toggleFractalKanban: () => undefined,
  });

  registry.start();
  assert.equal(registered.size, 10);
  assert.ok(registered.has("v2-open-workbench"));
  assert.ok(registered.has("v2-dispatch-active-task"));
  assert.ok(registered.has("v2-toggle-fractal-kanban"));
  registry.stop();
  assert.equal(registered.size, 0);
});
