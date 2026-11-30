import assert from "node:assert/strict";
import test from "node:test";

import {
  encodeTaskDragPayload,
  handleSessionDroppedOnEditorLine,
  handleTaskDroppedOnAgent,
  SPIRAL_TASK_DRAG_MIME,
  type TaskDragPayload,
} from "../../../src/adapters/drag-drop-bridge.ts";
import {
  collectPendingReplies,
  extractReplyQuickOptions,
  sendReplyAndResume,
  type PendingReplyItem,
} from "../../../src/agent-deck/dispatch/reply-router.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { TriPaneCoordinator } from "../../../src/agent-deck/runtime/tri-pane-coordinator.ts";
import type { DeduplicatedSession } from "../../../src/core/dedup.ts";
import { V2SettingsStore } from "../../../src/runtime/v2-settings.ts";
import { mountAgentDeckSurface } from "../../../src/ui/deck/deck-view.ts";
import { renderReplyInboxSection } from "../../../src/ui/deck/reply-inbox.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";
import { parseJournalDocument } from "../../../src/workspace/journal-parser.ts";

class FakeDomNode {
  readonly tagName: string;
  readonly children: FakeDomNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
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
  draggable = false;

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

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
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

test("Reply Router extracts quick-choice pills, writes answers atomically (record-only & send-and-resume), and ReplyInbox UI interacts cleanly", async () => {
  assert.deepEqual(extractReplyQuickOptions("导出报告需要 PDF 还是 HTML？"), ["PDF", "HTML"]);
  assert.deepEqual(extractReplyQuickOptions("输出格式（PDF / HTML / JSON）？"), ["PDF", "HTML", "JSON"]);

  const dailyMd = [
    "- NEEDOK? @claude 导出季度报告 ^rep-1",
    "  - 🔗 [Claude: 导出季度报告](agent-deck://session/claude/sess-rep1)",
    "  - ❓ 导出报告需要 PDF 还是 HTML？",
  ].join("\n");
  const port = new MemoryJournalTextPort({ "2026-12-01.md": dailyMd });
  const queue = new BlockWriteQueue();
  const host = new MemoryHostPort();
  const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  host.setSpawnHandler((command, args) => {
    spawnCalls.push({ command, args });
    return { ok: true, exitCode: 0, stdout: "resumed", stderr: "", timedOut: false };
  });

  const session: DeduplicatedSession = {
    sessionId: "sess-rep1",
    provider: "claude",
    title: "导出季度报告",
    workspacePath: "/repo/reports",
    status: "waiting-reply",
    startedAtEpochMs: 1_000,
    lastActiveAtEpochMs: 2_000,
    activeMinutes: 5,
    usage: {},
    rounds: [],
    toolCalls: [],
    boundBlockId: "rep-1",
    boundNotePath: "2026-12-01.md",
    subsessionCount: 0,
    mergedSourceSessionIds: ["sess-rep1"],
  };

  const doc = parseJournalDocument("2026-12-01.md", dailyMd);
  const pending = collectPendingReplies([session], doc);
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]!.quickOptions, ["PDF", "HTML"]);

  // 1. Record-only writes `- ✍️ 答: PDF`, transitions NEEDOK? -> DOING, ZERO CLI spawns
  const recRes = await sendReplyAndResume(
    { host, queue, textPort: port },
    pending[0]!,
    "PDF",
    "record-only",
  );
  assert.equal(recRes.ok, true);
  assert.equal(recRes.wroteJournal, true);
  assert.equal(recRes.resumedAgent, false);
  assert.equal(spawnCalls.length, 0);
  const afterRec = port.snapshot("2026-12-01.md")!;
  assert.match(afterRec, /^- DOING @claude 导出季度报告 \^rep-1$/m);
  assert.match(afterRec, /✍️ 答: PDF/);

  // 2. Send-and-resume invokes safe CLI resume argv
  const sendRes = await sendReplyAndResume(
    { host, queue, textPort: port },
    pending[0]!,
    "PDF + 附图表",
    "send-and-resume",
  );
  assert.equal(sendRes.ok, true);
  assert.equal(sendRes.resumedAgent, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0]!.command, "claude");
  assert.deepEqual(spawnCalls[0]!.args, ["--resume", "sess-rep1", "-p", "PDF + 附图表"]);

  // 3. Reply Inbox DOM rendering + quick-pill selection + jump source
  const fakeDoc = new FakeDocument();
  let jumped: { path: string; line: number } | undefined;
  let submitted: { item: PendingReplyItem; answer: string; mode: string } | undefined;
  const inbox = renderReplyInboxSection(fakeDoc as unknown as Document, {
    items: pending,
    locale: "zh-CN",
    onJumpToSource: (path, line) => {
      jumped = { path, line };
    },
    onSubmitReply: (item, answer, mode) => {
      submitted = { item, answer, mode };
    },
  }) as unknown as FakeDomNode;

  inbox.findAll((n) => n.dataset.replyAction === "jump-source")[0]!.dispatch("click");
  assert.deepEqual(jumped, { path: "2026-12-01.md", line: 0 });
  inbox.findAll((n) => n.dataset.quickOption === "HTML")[0]!.dispatch("click");
  inbox.findAll((n) => n.dataset.replyAction === "send-and-resume")[0]!.dispatch("click");
  assert.equal(submitted?.answer, "HTML");
  assert.equal(submitted?.mode, "send-and-resume");
});

test("Bidirectional Drag-Drop handles task->agent (normal vs Shift) and session->editor (empty, nest child, Alt direct bind)", async () => {
  const payload: TaskDragPayload = { path: "2026-12-01.md", lineNumber: 1, title: "写单测" };
  let immediateCount = 0;
  let modalCount = 0;
  const handlers = {
    dispatchImmediate: () => {
      immediateCount += 1;
    },
    openDispatchModal: () => {
      modalCount += 1;
    },
  };

  assert.equal(await handleTaskDroppedOnAgent(payload, "claude", { shiftKey: false }, handlers), "immediate");
  assert.equal(await handleTaskDroppedOnAgent(payload, "codex", { shiftKey: true }, handlers), "modal");
  assert.equal(immediateCount, 1);
  assert.equal(modalCount, 1);

  const md = [
    "- DOING [#A] 45m 手工主任务",
    "",
    "- TODO 30m 待直接绑定任务",
  ].join("\n");
  const port = new MemoryJournalTextPort({ "2026-12-01.md": md });
  const queue = new BlockWriteQueue();

  // 1. Default drop on existing task line -> nests as child WITHOUT altering parent text/estimate
  const nestRes = await handleSessionDroppedOnEditorLine(
    queue,
    port,
    "2026-12-01.md",
    0,
    { sessionId: "sess-nest99", provider: "claude", title: "调研并发队列" },
    { altKey: false },
  );
  assert.equal(nestRes.ok, true);
  assert.equal(nestRes.ok && nestRes.meta?.mode, "nest-child");
  const afterNest = port.snapshot("2026-12-01.md")!;
  assert.equal(afterNest.split("\n")[0], "- DOING [#A] 45m 手工主任务");
  assert.match(afterNest, /^  - DOING @claude 调研并发队列 \^ad-ssnest99$/m);

  // 2. Drop on empty line -> creates new bound task
  const emptyIdx = afterNest.split("\n").findIndex((l) => l.trim() === "");
  const createRes = await handleSessionDroppedOnEditorLine(
    queue,
    port,
    "2026-12-01.md",
    emptyIdx,
    { sessionId: "sess-new88", provider: "codex", title: "生成迁移脚本" },
  );
  assert.equal(createRes.ok, true);
  assert.equal(createRes.ok && createRes.meta?.mode, "create-new");

  // 3. Alt + Drop on task line -> 1:1 direct bind preserving manual estimate & title
  const directIdx = port.snapshot("2026-12-01.md")!.split("\n").findIndex((l) => l.includes("待直接绑定任务"));
  const bindRes = await handleSessionDroppedOnEditorLine(
    queue,
    port,
    "2026-12-01.md",
    directIdx,
    { sessionId: "sess-alt77", provider: "antigravity", title: "Direct session" },
    { altKey: true },
  );
  assert.equal(bindRes.ok, true);
  assert.equal(bindRes.ok && bindRes.meta?.mode, "direct-bind");
  const finalMd = port.snapshot("2026-12-01.md")!;
  assert.match(finalMd, /^- TODO 30m 待直接绑定任务 \^ad-essalt77$/m);
  assert.match(finalMd, /agent-deck:\/\/session\/antigravity\/sess-alt77/);
});

test("TriPaneCoordinator coalesces burst mutations within <= 100ms, pulses line on navigate, and AgentDeck surface routes drop + Reply Inbox", async () => {
  const opened: Array<{ path: string; line: number }> = [];
  const highlights: Array<{ path: string; line: number }> = [];
  let plannerUpdates = 0;
  let deckUpdates = 0;

  const coordinator = new TriPaneCoordinator({
    debounceMs: 30,
    onOpenLine: (path, line) => {
      opened.push({ path, line });
    },
  });
  assert.ok(coordinator.debounceMs <= 100);
  coordinator.subscribePlanner(() => {
    plannerUpdates += 1;
  });
  coordinator.subscribeDeck(() => {
    deckUpdates += 1;
  });
  coordinator.subscribeHighlight((evt) => {
    highlights.push({ path: evt.path, line: evt.lineNumber });
  });

  // Burst of 5 mutations coalesces into 1 refresh per pane
  for (let i = 0; i < 5; i += 1) {
    coordinator.notifyJournalMutated("2026-12-01.md", i);
  }
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(plannerUpdates, 1);
  assert.equal(deckUpdates, 1);

  await coordinator.navigateToJournalLine("2026-12-01.md", 12);
  assert.deepEqual(opened, [{ path: "2026-12-01.md", line: 12 }]);
  assert.deepEqual(highlights, [{ path: "2026-12-01.md", line: 12 }]);
  coordinator.dispose();
  assert.equal(coordinator.hasPendingFlush, false);

  // Verify AgentDeck surface embeds Reply Inbox & accepts Shift+drop on Agent Matrix card
  const host = new MemoryHostPort({ files: { "/Users/test/.claude/projects/p/s1.jsonl": "" } });
  const settingsStore = new V2SettingsStore();
  const runtime = new AgentDeckRuntime({ host, getSettings: () => settingsStore.settings });
  await runtime.scanNow();

  const fakeDoc = new FakeDocument();
  const root = fakeDoc.createElement("div");
  let droppedOnDeck: { provider: string; shiftKey: boolean; title: string } | undefined;
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    getPendingReplies: () => [
      {
        id: "r-1",
        sessionId: "s-1",
        provider: "claude",
        title: "Need OK",
        question: "选 PDF 还是 HTML？",
        quickOptions: ["PDF", "HTML"],
        sourcePath: "2026-12-01.md",
        lineNumber: 3,
      },
    ],
    onTaskDroppedOnAgent: (taskPayload, provider, shiftKey) => {
      droppedOnDeck = { provider, shiftKey, title: taskPayload.title };
    },
  });

  assert.equal(root.findAll((n) => n.className === "spiral-day-reply-inbox").length, 1);
  const agentCard = root.findAll((n) => n.className === "spiral-day-deck__agent-card")[0]!;
  agentCard.dispatch("drop", {
    shiftKey: true,
    dataTransfer: {
      getData: (mime: string) =>
        mime === SPIRAL_TASK_DRAG_MIME
          ? encodeTaskDragPayload({ path: "2026-12-01.md", lineNumber: 2, title: "Dragged task" })
          : "",
    },
  });
  assert.ok(droppedOnDeck);
  assert.equal(droppedOnDeck.shiftKey, true);
  assert.equal(droppedOnDeck.title, "Dragged task");

  surface.destroy();
  runtime.dispose();
  settingsStore.dispose();
});
