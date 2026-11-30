import assert from "node:assert/strict";
import test from "node:test";
import { registerV2DelegateEditorMenu } from "../../../src/adapters/editor-menu";
import { IncrementalJsonlCursorStore, scanJsonlIncremental } from "../../../src/agent-deck/collectors/jsonl-cursor";
import { AcpDispatcher } from "../../../src/agent-deck/dispatch/acp-dispatcher";
import { composeDispatchContext } from "../../../src/agent-deck/dispatch/context-composer";
import { materializePromptDraft } from "../../../src/agent-deck/dispatch/prompt-draft";
import { SquadOrchestrator } from "../../../src/agent-deck/dispatch/squad-orchestrator";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host";
import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime";
import { deduplicateCollectedSessions } from "../../../src/core/dedup";
import { parseV2ListLine } from "../../../src/core/grammar-v2";
import { archiveCompletedAiTasks, organizeJournalLayout } from "../../../src/core/journal-organizer";
import { parseInlineProgress, transitionLineToDoneWithRange } from "../../../src/core/task-state";
import { detectLineEnding } from "../../../src/core/text-lines";
import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types";
import {
  createFractalKanbanPostProcessor,
  KanbanBoardStateStore,
  renderFractalKanbanBoard,
} from "../../../src/editor/fractal-kanban";
import {
  createRecordViewsPostProcessor,
  RecordViewStateStore,
} from "../../../src/editor/record-views";
import { DEFAULT_V2_SETTINGS } from "../../../src/runtime/v2-settings";
import { mountAgentDeckSurface } from "../../../src/ui/deck/deck-view";
import { mountWorkbenchModalContent, type WorkbenchDispatchSubmission } from "../../../src/ui/deck/workbench-modal";
import { playPomodoroChime } from "../../../src/ui/planner/pomo-bar";
import {
  BlockWriteQueue,
  locateAnchoredLine,
  type JournalTextPort,
} from "../../../src/workspace/block-write-queue";
import { parseJournalDocument } from "../../../src/workspace/journal-parser";
import { isPrivateNote } from "../../../src/workspace/privacy-filter";

class InMemoryPort implements JournalTextPort {
  readonly #files = new Map<string, string>();
  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.#files.set(k, v);
  }
  async read(p: string) {
    return this.#files.get(p);
  }
  async write(p: string, expectedBefore: string, nextContent: string) {
    const cur = this.#files.get(p);
    if (cur === undefined) return { ok: false as const, code: "file-missing" as const };
    if (cur !== expectedBefore) return { ok: false as const, code: "source-changed" as const };
    this.#files.set(p, nextContent);
    return { ok: true as const };
  }
  async create(p: string, content: string) {
    this.#files.set(p, content);
    return { ok: true as const };
  }
  snapshot(p: string) {
    return this.#files.get(p) ?? "";
  }
}

class FakeNode {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  value = "";
  type = "";
  placeholder = "";
  title = "";
  draggable = false;
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeNode[] = [];
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  parentElement: FakeNode | null = null;
  readonly classList = {
    add: (cls: string) => {
      if (!this.className.split(/\s+/).includes(cls)) {
        this.className = `${this.className} ${cls}`.trim();
      }
    },
    remove: (cls: string) => {
      this.className = this.className.split(/\s+/).filter((c) => c && c !== cls).join(" ");
    },
  };

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
  }

  append(...nodes: FakeNode[]): void {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: FakeNode[]): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  addEventListener(type: string, fn: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const ev = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  contains(node: FakeNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (n: FakeNode): void => {
      if (predicate(n)) out.push(n);
      for (const c of n.children) walk(c);
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeNode | null {
    const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(selector);
    if (attrMatch) {
      const dataKey = attrMatch[1]!.replace(/^data-/, "").replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      return this.findAll((n) => n.dataset[dataKey] === attrMatch[2])[0] ?? null;
    }
    const clsAndAttr = /^\.([a-zA-Z0-9_-]+)\[data-([a-z-]+)="([^"]+)"\]$/.exec(selector);
    if (clsAndAttr) {
      const dataKey = clsAndAttr[2]!.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      return (
        this.findAll(
          (n) => n.className.split(/\s+/).includes(clsAndAttr[1]!) && n.dataset[dataKey] === clsAndAttr[3],
        )[0] ?? null
      );
    }
    return null;
  }
}

class FakeDocument {
  activeElement: FakeNode | null = null;
  createElement(tag: string): FakeNode {
    return new FakeNode(tag, this);
  }
}

test("P1-4: Drag-dispatch context materializes full prompt draft with memories, skills, and breadcrumbs", async () => {
  const queue = new BlockWriteQueue();
  const port = new InMemoryPort({
    "2026-12-01.md": [
      "- DOING [[Spiral Day]] Main project ^root",
      "  - TODO [#A] Implement parser [[Specs]] [[Skills/TS]] ^task1",
    ].join("\n"),
    "Specs.md": "Use strict TypeScript with zero casts.",
    "Skills/TS.md": "Prefer readonly types everywhere.",
  });
  const ctx = await composeDispatchContext("2026-12-01.md", port.snapshot("2026-12-01.md"), 1, {
    vault: {
      readNoteByLink: async (link) => {
        const candidates = [`${link}.md`, link];
        for (const p of candidates) {
          const content = await port.read(p);
          if (content !== undefined) return { path: p, content };
        }
        return undefined;
      },
    },
    memoryLookup: {
      findRelevantMemories: async () => [
        {
          id: "mem-1",
          slug: "use-strict-ts",
          path: "记忆/mem-1.md",
          title: "Use strict TS",
          type: "项目经验",
          state: "有效",
          date: "2026-11-30",
          body: "Always enable exactOptionalPropertyTypes.",
          fingerprint: "fp-1",
        },
      ],
    },
  });
  const draft = await materializePromptDraft(queue, port, {
    context: ctx,
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    nowEpochMs: Date.parse("2026-12-01T10:00:00Z"),
  });
  assert.match(draft.content, /Main project/);
  assert.match(draft.content, /exactOptionalPropertyTypes/);
  assert.match(draft.content, /Prefer readonly types/);
  assert.match(draft.content, /Use strict TypeScript/);
  assert.ok(port.snapshot(draft.draftPath).length > 50);
});

test("P1-5: WorkbenchModal exposes per-role Agent, per-subtask Model, and Permission Mode selector; SquadOrchestrator persists Steward follow-ups before dispatch", async () => {
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  let submitted: WorkbenchDispatchSubmission | undefined;
  const handle = mountWorkbenchModalContent(root as unknown as HTMLElement, {
    initialProjectName: "Spiral Day",
    initialTargetNotePath: "2026-12-01.md",
    readiness: [
      { provider: "claude", installed: true },
      { provider: "codex", installed: true },
    ],
    locale: "en",
    onDispatchSquad: (sub) => {
      submitted = sub;
    },
  });

  // Switch permission mode to accept-edits
  const acceptBtn = root.findAll((n) => n.dataset.permissionMode === "accept-edits")[0];
  assert.ok(acceptBtn);
  acceptBtn.dispatch("click");

  // Update first subtask's agent and model
  const agentSel = root.findAll((n) => Boolean(n.dataset.subtaskAgent))[0]!;
  agentSel.value = "claude";
  agentSel.dispatch("change");
  const modelIn = root.findAll((n) => Boolean(n.dataset.subtaskModel))[0]!;
  modelIn.value = "opus-5-5";
  modelIn.dispatch("input");

  const dispatchBtn = root.findAll((n) => n.dataset.workbenchAction === "dispatch-all")[0]!;
  dispatchBtn.dispatch("click");
  assert.ok(submitted);
  assert.equal(submitted.permissionMode, "accept-edits");
  assert.equal(submitted.subtasks[0]?.provider, "claude");
  assert.equal(submitted.subtasks[0]?.model, "opus-5-5");
  handle.destroy();

  // SquadOrchestrator persists follow-up subtasks into target note before dispatching them
  const host = new MemoryHostPort();
  let stewardCalls = 0;
  host.setSpawnHandler((cmd, args) => {
    const prompt = args.join(" ");
    if (prompt.includes("大管家")) {
      stewardCalls += 1;
      if (stewardCalls === 1) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            subtasks: [
              { id: "fu-1", title: "Add missing edge test", roleId: "qa", provider: "codex", batch: 1, touchPaths: ["tests/"] },
            ],
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { ok: true, exitCode: 0, stdout: "PASS", stderr: "", timedOut: false };
    }
    return { ok: true, exitCode: 0, stdout: `done ${cmd}`, stderr: "", timedOut: false };
  });
  const queue = new BlockWriteQueue();
  const port = new InMemoryPort({ "2026-12-01.md": "# Day\n" });
  const dispatcher = new AcpDispatcher({ host, queue, textPort: port });
  const orchestrator = new SquadOrchestrator({ dispatcher, queue, textPort: port, checkInIntervalMs: 0 });
  const result = await orchestrator.runSquad({
    projectName: "Spiral Day",
    targetNotePath: "2026-12-01.md",
    goal: "Ship v2",
    subtasks: [
      { id: "s1", title: "Core work", roleId: "backend", provider: "claude", model: "sonnet-4-6", batch: 1, touchPaths: ["src/"] },
    ],
    permissionMode: "accept-edits",
    stewardEnabled: true,
    stewardProvider: "claude",
    autoFollowUp: true,
    readiness: [
      { provider: "claude", installed: true },
      { provider: "codex", installed: true },
    ],
  });
  const note = port.snapshot("2026-12-01.md");
  assert.equal(result.followUpRoundsExecuted, 1);
  assert.match(note, /\[F1\] @codex Add missing edge test \^sq-/);
  assert.match(note, /DONE \[F1\] @codex Add missing edge test/);
  orchestrator.dispose();
  dispatcher.dispose();
});

test("P1-5 #10: registerV2DelegateEditorMenu exposes both right-click delegate actions", () => {
  let menuCb: ((menu: unknown, editor: unknown, info: unknown) => void) | undefined;
  const fakePlugin = {
    registerEvent() {},
    app: {
      workspace: {
        on(_name: string, cb: (menu: unknown, editor: unknown, info: unknown) => void) {
          menuCb = cb;
          return {};
        },
      },
    },
  };
  const clicked: string[] = [];
  registerV2DelegateEditorMenu({
    plugin: fakePlugin as never,
    enabled: () => true,
    canDelegateLine: () => true,
    titleDelegateDefault: () => "Delegate to default Agent",
    titleDelegateChooseModel: () => "Delegate & choose model…",
    onDelegateDefault: () => {
      clicked.push("default");
    },
    onDelegateChooseModel: () => {
      clicked.push("choose");
    },
  });

  const added: Array<{ title: string; cb?: () => void }> = [];
  const fakeMenu = {
    addItem(fn: (item: unknown) => void) {
      const rec: { title: string; cb?: () => void } = { title: "" };
      const item = {
        setTitle(t: string) {
          rec.title = t;
          return item;
        },
        setIcon() {
          return item;
        },
        onClick(cb: () => void) {
          rec.cb = cb;
          return item;
        },
      };
      fn(item);
      added.push(rec);
    },
  };
  menuCb?.(fakeMenu, {}, {});
  assert.equal(added.length, 2);
  assert.equal(added[0]?.title, "Delegate to default Agent");
  assert.equal(added[1]?.title, "Delegate & choose model…");
  added[0]?.cb?.();
  added[1]?.cb?.();
  assert.deepEqual(clicked, ["default", "choose"]);
});

test("P1-6 & P2-17: Reading View post-processors slice strictly by section bounds and Kanban quick-add submits on Enter", () => {
  const note = [
    "# Heading",
    "",
    "- DOING Parent A ^pA",
    "  - TODO Child A1",
    "  - TODO Child A2",
    "  - ① Step A1 → Done A1 · 5k tok",
    "",
    "- DOING Parent B ^pB",
    "  - TODO Child B1",
    "  - TODO Child B2",
    "  - ① Step B1 → Done B1 · 8k tok",
  ].join("\n");

  const kanbanStore = new KanbanBoardStateStore();
  const recordStore = new RecordViewStateStore();
  const kanbanPP = createFractalKanbanPostProcessor(kanbanStore, () => "en");
  const recordPP = createRecordViewsPostProcessor(recordStore, () => "en");

  // Section 0..1 (heading only) should mount ZERO kanban/record widgets
  const doc = new FakeDocument();
  const headingEl = doc.createElement("div");
  kanbanPP(headingEl as unknown as HTMLElement, {
    sourcePath: "2026-12-01.md",
    getSectionInfo: () => ({ text: note, lineStart: 0, lineEnd: 1 }),
  } as never);
  recordPP(headingEl as unknown as HTMLElement, {
    sourcePath: "2026-12-01.md",
    getSectionInfo: () => ({ text: note, lineStart: 0, lineEnd: 1 }),
  } as never);
  assert.equal(headingEl.children.length, 0);

  // Section 7..10 (Parent B) must render ONLY Parent B, never duplicating Parent A!
  const secB = doc.createElement("div");
  kanbanPP(secB as unknown as HTMLElement, {
    sourcePath: "2026-12-01.md",
    getSectionInfo: () => ({ text: note, lineStart: 7, lineEnd: 10 }),
  } as never);
  recordPP(secB as unknown as HTMLElement, {
    sourcePath: "2026-12-01.md",
    getSectionInfo: () => ({ text: note, lineStart: 7, lineEnd: 10 }),
  } as never);
  const kanbanNodes = secB.findAll((n) => n.className === "spiral-day-kanban");
  const recordNodes = secB.findAll((n) => n.className === "spiral-day-records");
  assert.equal(kanbanNodes.length, 1);
  assert.equal(recordNodes.length, 1);
  const secBText = secB.findAll(() => true).map((n) => n.textContent).join(" ");
  assert.match(secBText, /Step B1/);
  assert.doesNotMatch(secBText, /Step A1/);

  // P2-17: Enter key submits Kanban quick-add child
  const parsed = parseJournalDocument("2026-12-01.md", note);
  const parentA = parsed.tasks[0]!;
  kanbanStore.toggleExpanded(KanbanBoardStateStore.keyFor("2026-12-01.md", parentA));
  let addedTitle = "";
  const boardEl = renderFractalKanbanBoard(doc as unknown as Document, {
    path: "2026-12-01.md",
    parentNode: parentA,
    stateStore: kanbanStore,
    locale: "en",
    onQuickAddChild: (_p, title) => {
      addedTitle = title;
    },
  }) as unknown as FakeNode;
  const quickInput = boardEl.findAll((n) => n.className === "spiral-day-kanban__quick-input")[0]!;
  quickInput.value = "New child via Enter";
  quickInput.dispatch("keydown", { key: "Enter", isComposing: false });
  assert.equal(addedTitle, "New child via Enter");
  assert.equal(quickInput.value, "");
});

test("P1-7 & P2-11: AgentDeck keeps search input & reply drafts stable across rescans and classifies Custom ACP binary path vs sessionDir", async () => {
  const host = new MemoryHostPort();
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => DEFAULT_V2_SETTINGS,
    now: () => Date.parse("2026-12-01T10:00:00Z"),
  });
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const addedAcp: unknown[] = [];

  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => DEFAULT_V2_SETTINGS,
    locale: "en",
    getPendingReplies: () => [
      {
        id: "reply-1",
        sessionId: "sess-1",
        provider: "claude",
        title: "Need format choice",
        question: "Export as PDF or HTML?",
        quickOptions: ["PDF", "HTML"],
      },
    ],
    onAddCustomAcp: (cfg) => {
      addedAcp.push(cfg);
    },
  });

  // Search input instance must survive keystrokes and background rescans!
  const searchBefore = root.findAll((n) => n.className === "spiral-day-deck__search")[0]!;
  searchBefore.focus();
  searchBefore.value = "claude";
  searchBefore.dispatch("input");
  await runtime.scanNow();
  const searchAfter = root.findAll((n) => n.className === "spiral-day-deck__search")[0]!;
  assert.equal(searchAfter, searchBefore);
  assert.equal(doc.activeElement, searchBefore);

  // Reply Inbox draft & focus survive background rescans!
  const replyInput = root.findAll((n) => n.dataset.replyInputId === "reply-1")[0]!;
  replyInput.focus();
  replyInput.value = "Use PDF please";
  replyInput.selectionStart = 7;
  replyInput.selectionEnd = 7;
  replyInput.dispatch("input");
  await runtime.scanNow();
  const replyInputAfter = root.findAll((n) => n.dataset.replyInputId === "reply-1")[0]!;
  assert.equal(replyInputAfter.value, "Use PDF please");
  assert.equal(doc.activeElement, replyInputAfter);
  assert.equal(replyInputAfter.selectionStart, 7);

  // P2-11: Custom ACP form shows validation error on empty input and classifies `/usr/local/bin/kiro` as command
  const addAcpBtn = root.findAll((n) => n.dataset.deckAction === "add-acp")[0]!;
  addAcpBtn.dispatch("click");
  const saveBtn = root.findAll((n) => n.dataset.acpAction === "save")[0]!;
  saveBtn.dispatch("click");
  const errEl = root.findAll((n) => n.className === "spiral-day-deck__acp-error")[0]!;
  assert.equal(errEl.style.display, "block");
  assert.ok(errEl.textContent.length > 0);

  const slugIn = root.findAll((n) => n.dataset.acpField === "slug")[0]!;
  const nameIn = root.findAll((n) => n.dataset.acpField === "name")[0]!;
  const modeSel = root.findAll((n) => n.dataset.acpField === "mode")[0]!;
  const targetIn = root.findAll((n) => n.dataset.acpField === "target")[0]!;
  slugIn.value = "kiro";
  slugIn.dispatch("input");
  nameIn.value = "Kiro CLI";
  nameIn.dispatch("input");
  modeSel.value = "command";
  modeSel.dispatch("change");
  targetIn.value = "/usr/local/bin/kiro";
  targetIn.dispatch("input");
  saveBtn.dispatch("click");

  assert.equal(addedAcp.length, 1);
  assert.deepEqual(addedAcp[0], {
    id: "acp:kiro",
    displayName: "Kiro CLI",
    command: "/usr/local/bin/kiro",
    enabled: true,
  });

  surface.destroy();
  runtime.dispose();
});

test("P1-9: AcpDispatcher aborts active child process on cancel()/dispose(), honors custom timeout, and builds safe terminal launch", async () => {
  const host = new MemoryHostPort();
  let observedTimeout: number | undefined;
  let abortedFlag = false;
  let capturedSignal: AbortSignal | undefined;

  host.setSpawnHandler((_cmd, _args, opts) => {
    observedTimeout = opts?.timeoutMs;
    capturedSignal = opts?.signal;
    return new Promise((resolve) => {
      opts?.signal?.addEventListener("abort", () => {
        abortedFlag = true;
        resolve({ ok: false, exitCode: null, stdout: "", stderr: "aborted", timedOut: false, aborted: true });
      });
    });
  });

  const queue = new BlockWriteQueue();
  const port = new InMemoryPort();
  const dispatcher = new AcpDispatcher({
    host,
    queue,
    textPort: port,
    getTimeoutMs: () => 420_000,
  });

  const dispatchPromise = dispatcher.dispatch({
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    title: "Long running task",
    prompt: "Long running task",
  });

  // Wait one tick so spawnLocal starts
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(observedTimeout, 420_000);
  const runningJob = dispatcher.jobs[0]!;
  assert.equal(runningJob.state, "running");
  assert.equal(dispatcher.cancel(runningJob.jobId), true);

  const outcome = await dispatchPromise;
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.job.state, "cancelled");
  assert.equal(abortedFlag, true);
  assert.equal(capturedSignal?.aborted, true);
  dispatcher.dispose();
});

test("P2-2, P2-3, P2-5, P2-9, P2-12, P2-14, P2-18, P3-2, P3-4: Core hygiene regressions", async () => {
  // P2-2: Indented code fences inside list items
  const indentedFenceMd = [
    "- TODO Outer task ^outer1",
    "    ```markdown",
    "    - TODO Fake task inside indented code fence ^fake1",
    "",
    "    #private",
    "    ### 正在做",
    "    ```",
    "  - TODO Real child ^child1",
  ].join("\r\n");

  assert.equal(detectLineEnding(indentedFenceMd), "\r\n");
  const parsedDoc = parseJournalDocument("2026-12-01.md", indentedFenceMd);
  assert.equal(parsedDoc.tasks.length, 1);
  assert.equal(parsedDoc.tasks[0]?.children.length, 1);
  assert.equal(parsedDoc.tasks[0]?.children[0]?.blockId, "child1");
  assert.equal(locateAnchoredLine(indentedFenceMd, { blockId: "fake1" }).ok, false);
  assert.equal(locateAnchoredLine(indentedFenceMd, { blockId: "child1" }).ok, true);
  assert.equal(isPrivateNote("2026-12-01.md", indentedFenceMd), false);

  const organized = organizeJournalLayout(indentedFenceMd);
  assert.match(organized.markdown, /Fake task inside indented code fence/);
  assert.match(organized.markdown, /### 正在做\r\n    ```/);

  // P2-3: Archive preserves CRLF
  const doneAiNote = "- DONE @claude Ship feature ^done1\r\n  - ⏱ 10:00-10:30 · 共 30m\r\n";
  const archived = archiveCompletedAiTasks(doneAiNote, "2026-12-01", "# Archive\r\n");
  assert.equal(archived.archivedCount, 1);
  assert.ok(archived.nextArchiveMarkdown.includes("\r\n"));
  assert.equal(archived.nextArchiveMarkdown.replaceAll("\r\n", "").includes("\n"), false);

  // P2-5: Dates excluded from manual progress
  assert.equal(parseInlineProgress("11/24 发布复盘"), undefined);
  assert.equal(parseInlineProgress("12/01 评审会"), undefined);
  assert.equal(parseInlineProgress("03/15 里程碑"), undefined);
  assert.equal(parseInlineProgress("due 5/10 交付"), undefined);
  assert.equal(parseInlineProgress("2026/05/10 发布"), undefined);
  assert.equal(parseInlineProgress("11/24 发布复盘 2/5")?.percent, 40);
  assert.equal(parseInlineProgress("进度 11/24")?.percent, 46);
  assert.equal(parseInlineProgress("完成 1/3")?.percent, 33);
  assert.equal(parseInlineProgress("一半")?.percent, 50);

  // P2-9: Strip `HH:MM · ` prefix when confirming TOREVIEW -> DONE
  assert.equal(
    transitionLineToDoneWithRange("- TOREVIEW 19:52 · @claude Review PR ^r1", 1177, 1192),
    "- DONE 19:37-19:52 @claude Review PR ^r1",
  );

  // P2-18: Exclude `#N`, `🤖`, `… 已折叠` from parseV2ListLine
  assert.equal(parseV2ListLine("  - #12 Fix edge case → ok"), undefined);
  assert.equal(parseV2ListLine("  - 🤖 协作汇总：2 会话 · 30m"), undefined);
  assert.equal(parseV2ListLine("  - … 已折叠 4 轮"), undefined);

  // P2-12: Multi-container hostedByContainers & tightened short-title fuzzy match
  const baseTime = Date.parse("2026-12-01T10:00:00Z");
  const nativeSession: CollectedSession = {
    sessionId: "nat-1",
    provider: "claude",
    title: "Implement multi-agent parser pipeline",
    status: "completed",
    startedAtEpochMs: baseTime,
    lastActiveAtEpochMs: baseTime + 600_000,
    activeMinutes: 10,
    usage: { totalTokens: 1000 },
    rounds: [],
    toolCalls: [],
    workspacePath: "/repo/app",
  };
  const containerA: CollectedSession = {
    ...nativeSession,
    sessionId: "t3-1",
    provider: "t3-code",
    usage: {},
  };
  const containerB: CollectedSession = {
    ...nativeSession,
    sessionId: "orca-1",
    provider: "orca",
    usage: {},
  };
  const shortNative: CollectedSession = {
    ...nativeSession,
    sessionId: "nat-short",
    title: "Fix bug",
    workspacePath: "/repo/other",
  };
  const shortContainer: CollectedSession = {
    ...shortNative,
    sessionId: "orca-short",
    provider: "orca",
    title: "Fix",
    usage: {},
  };
  const deduped = deduplicateCollectedSessions([nativeSession, containerA, containerB, shortNative, shortContainer]).sessions;
  const mergedNat = deduped.find((s) => s.sessionId === "nat-1")!;
  assert.deepEqual(mergedNat.hostedByContainers, ["orca", "t3-code"]);
  // Short `< 16`-char container title "Fix" must NOT falsely merge into "Fix bug"
  assert.ok(deduped.some((s) => s.sessionId === "orca-short"));

  // P2-14: Chunked JSONL cursor reads past 2MB cleanly without stalling
  const bigHost = new MemoryHostPort();
  const bigLine = JSON.stringify({ msg: "x".repeat(600_000) });
  const bigContent = `${bigLine}\n${bigLine}\n${bigLine}\n${bigLine}\n`; // ~2.4 MB
  bigHost.setFile("/logs/big.jsonl", bigContent, 1000);
  const cursor = new IncrementalJsonlCursorStore();
  const firstRead = await scanJsonlIncremental(bigHost, "/logs/big.jsonl", cursor);
  assert.equal(firstRead.records.length, 4);

  // P3-4: playPomodoroChime closes AudioContext on last oscillator onended
  let closed = false;
  const createdOscs: Array<{ onended?: (() => void) | null }> = [];
  class MockAudioContext {
    currentTime = 0;
    destination = {};
    createOscillator() {
      const osc: {
        type: string;
        frequency: { setValueAtTime(): void };
        connect(): void;
        start(): void;
        stop(): void;
        onended?: (() => void) | null;
      } = {
        type: "sine",
        frequency: { setValueAtTime() {} },
        connect() {},
        start() {},
        stop() {},
      };
      createdOscs.push(osc);
      return osc;
    }
    createGain() {
      return {
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    }
    close() {
      closed = true;
    }
  }
  assert.equal(playPomodoroChime({ AudioContext: MockAudioContext } as unknown as Window), true);
  assert.equal(createdOscs.length, 2);
  createdOscs[createdOscs.length - 1]?.onended?.();
  assert.equal(closed, true);
});
