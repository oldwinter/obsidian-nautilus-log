import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { liveAutoLoggerOptions } from "../../../src/agent-deck/runtime/auto-logger.ts";
import { buildAgentResumeOnlyInvocation } from "../../../src/agent-deck/dispatch/reply-router.ts";
import {
  NotificationService,
  type NotificationFactory,
  type NotificationHandle,
  type NotificationSessionView,
} from "../../../src/agent-deck/runtime/notification-service.ts";
import { parseSpiralDayProtocolParams } from "../../../src/adapters/protocol-handler.ts";
import { archiveCompletedAiTasks } from "../../../src/core/journal-organizer.ts";
import type { SessionStatus } from "../../../src/core/v2-types.ts";
import { RecordViewStateStore } from "../../../src/editor/record-views.ts";
import { enWave2aArchive, enWave2aDispatch, enWave2aInline } from "../../../src/i18n/locales/en/wave2a.ts";
import { enAgentDeck } from "../../../src/i18n/locales/en/agent-deck.ts";
import { enPlanner } from "../../../src/i18n/locales/en/planner.ts";
import { zhCNWave2aArchive, zhCNWave2aDispatch, zhCNWave2aInline } from "../../../src/i18n/locales/zh-CN/wave2a.ts";
import { zhCNAgentDeck } from "../../../src/i18n/locales/zh-CN/agent-deck.ts";
import { zhCNPlanner } from "../../../src/i18n/locales/zh-CN/planner.ts";

async function mainSource(): Promise<string> {
  return readFile("src/main.ts", "utf8");
}

test("Wave 3 wiring: live auto-logger keeps every round and preserves the user's verbosity tier", () => {
  const options = liveAutoLoggerOptions({
    recordVerbosity: "concise",
    timingWriteStyle: "child-block",
    maxInlineReplyChars: 900,
    longReplyFolder: "Agent Deck/长回复",
    unboundInsertHeading: "### 正在做",
  });
  assert.equal(options.recordAllRounds, true);
  assert.equal(options.verbosity, "concise");
  assert.equal(options.maxInlineReplyChars, 900);

  const legacy = liveAutoLoggerOptions({
    recordVerbosity: "detailed",
    timingWriteStyle: "inline-prefix",
    maxInlineReplyChars: 1_200,
    longReplyFolder: "Agent Deck",
    unboundInsertHeading: "### Doing",
  });
  assert.equal(legacy.recordAllRounds, true);
  assert.equal(legacy.verbosity, "detailed");
  assert.equal(legacy.timingWriteStyle, "inline-prefix");
});

test("Wave 3 wiring: main.ts feeds passive sync through liveAutoLoggerOptions", async () => {
  const main = await mainSource();
  assert.match(main, /\.\.\.liveAutoLoggerOptions\(settings\)/);
  assert.match(main, /import \{[^}]*liveAutoLoggerOptions[^}]*\} from "\.\/agent-deck\/runtime\/auto-logger"/s);
});

test("Wave 3 wiring: NotificationService lazily fires only on transitions and honors settings", () => {
  const created: Array<{ title: string; body: string }> = [];
  let handles = 0;
  const factory: NotificationFactory = {
    isSupported: () => true,
    getPermission: () => "granted",
    create(title, options): NotificationHandle {
      created.push({ title, body: options.body });
      handles += 1;
      return { onclick: null, close() {} };
    },
  };
  const settings = { notifyOnWaiting: true, notifyOnReview: true, notifyOnHitLimit: true };
  const service = new NotificationService({
    getSettings: () => settings,
    createFactory: () => factory,
    onJump: () => undefined,
    locale: "en",
    now: () => 1_000,
  });

  const view = (status: SessionStatus, id = "s-1"): NotificationSessionView => ({
    sessionId: id,
    provider: "claude",
    title: "Fix groove",
    status,
    lastActiveAtEpochMs: 5_000,
  });

  // Baseline establishes silently; no factory construction or notification yet.
  assert.deepEqual(service.notifySnapshot([view("running")]), []);
  assert.equal(created.length, 0);

  const fired = service.notifySnapshot([view("waiting-reply")]);
  assert.equal(fired.length, 1);
  assert.equal(fired[0]?.status, "waiting-reply");
  assert.equal(created.length, 1);

  // Same transition never repeats.
  assert.deepEqual(service.notifySnapshot([view("waiting-reply")]), []);
  assert.equal(created.length, 1);

  settings.notifyOnReview = false;
  assert.deepEqual(service.notifySnapshot([view("completed")]), []);
  assert.equal(created.length, 1);

  settings.notifyOnReview = true;
  assert.deepEqual(service.notifySnapshot([view("running")]), []);
  assert.equal(service.notifySnapshot([view("completed")]).length, 1);
  assert.equal(created.length, 2);

  settings.notifyOnHitLimit = false;
  assert.deepEqual(service.notifySnapshot([view("running")]), []);
  assert.deepEqual(service.notifySnapshot([view("rate-limited")]), []);
  settings.notifyOnHitLimit = true;
  assert.deepEqual(service.notifySnapshot([view("running")]), []);
  assert.equal(service.notifySnapshot([view("rate-limited")]).length, 1);

  service.dispose();
  assert.equal(handles, 3);
});

test("Wave 3 wiring: NotificationService construction itself is side-effect free", () => {
  let factoryLookups = 0;
  const service = new NotificationService({
    getSettings: () => ({ notifyOnWaiting: true, notifyOnReview: true }),
    createFactory: () => {
      factoryLookups += 1;
      return {
        isSupported: () => true,
        getPermission: () => "granted",
        create: () => undefined,
      };
    },
    onJump: () => undefined,
  });
  assert.equal(service.baselineEstablished, false);
  assert.equal(factoryLookups, 0);
  service.dispose();
  assert.equal(factoryLookups, 0);
});

test("Wave 3 wiring: main.ts instantiates NotificationService lazily and disposes it on unload", async () => {
  const main = await mainSource();
  assert.match(main, /import \{[\s\S]*NotificationService[\s\S]*\} from "\.\/agent-deck\/runtime\/notification-service"/);
  assert.match(main, /this\.#notificationService \?\?= new NotificationService\(/);
  assert.match(main, /this\.#notificationService\.notifySnapshot\(/);
  assert.match(main, /this\.#notificationService\?\.dispose\(\)/);
  assert.match(main, /notifyOnWaiting: this\.#v2Settings\?\.settings\.notifyOnWaiting \?\? true/);
  assert.match(main, /notifyOnReview: this\.#v2Settings\?\.settings\.notifyOnReview \?\? true/);
  assert.match(main, /onJump: \(target\) =>/);
  assert.match(main, /#jumpToNotificationTarget/);
  assert.match(main, /#focusSessionInAgentDeck\(target\.sessionId\)/);
});

test("Wave 3 wiring: focus-session deep links and protocol handler target the Agent Deck", async () => {
  const main = await mainSource();
  assert.match(main, /onFocusSession: \(sessionId\) => this\.#focusSessionInAgentDeck\(sessionId\)/);
  assert.match(main, /onOpenSessionLink: \(sessionId\)/);
  assert.match(main, /#handleSessionLinkClick/);
  assert.match(main, /sessionLinkClickAction \?\? "deck"/);
  assert.match(main, /leaf\.view\.focusSession\(sessionId\)/);

  const intent = parseSpiralDayProtocolParams({ action: "focus-session", sessionId: "sess-1" });
  assert.deepEqual(intent, { action: "focus-session", sessionId: "sess-1" });
  assert.equal(parseSpiralDayProtocolParams({ action: "focus-session", sessionId: "../etc" }), undefined);
});

test("Wave 3 wiring: CM6 callbacks pass manual status, live minutes and session links", async () => {
  const main = await mainSource();
  assert.match(main, /onSelectStatus: \(path, lineNumber, nextStatus\) =>/);
  assert.match(main, /onOpenSessionLink: \(sessionId\) =>/);
  assert.match(main, /onFocusSession: \(sessionId\) =>/);
  assert.match(main, /getNowMinutes: \(\) => this\.#currentLocalMinutesOfDay\(\)/);
  assert.match(main, /onDispatchLine: \(payload, shiftKey\) => \{[\s\S]*?if \(shiftKey\)[\s\S]*?#openDispatchModalForTask\(payload\)/);
  assert.match(main, /#applyStatusToLine/);
  assert.match(main, /updateTaskStatus\(/);
});

test("Wave 3 wiring: drag-to-bind merges by default and multi-round history starts collapsed", async () => {
  const main = await mainSource();
  assert.match(main, /\{ altKey, dropPolicy: "merge-default" \}/);
  assert.match(main, /new RecordViewStateStore\(\{[\s\S]*?defaultCollapsed: true/);

  // Unit-level defaults stay backward compatible for existing callers.
  const legacy = new RecordViewStateStore();
  assert.equal(legacy.defaultCollapsed, false);
  const optedIn = new RecordViewStateStore({ defaultMode: "outline", defaultCollapsed: true });
  assert.equal(optedIn.defaultCollapsed, true);
});

test("Wave 3 wiring: explicit session drops still honor merge-default vs Alt-nest policy", async () => {
  // The bridge keeps its legacy default when dropPolicy is omitted; main.ts opts into merge-default.
  const bridge = await readFile("src/adapters/drag-drop-bridge.ts", "utf8");
  assert.match(bridge, /policy === "merge-default" \? !options\.altKey/);
  assert.match(bridge, /meta: Object\.freeze\(\{ mode: "nest-child"/);
});

test("Wave 3 wiring: ArchiveModal and DispatchModal are constructed with full context", async () => {
  const main = await mainSource();
  assert.match(main, /new ArchiveModal\(this\.app, \{/);
  assert.match(main, /completedCount: preview\.archivedCount/);
  assert.match(main, /initialInsertOrder: settings\.archiveInsertOrder/);
  assert.match(main, /\{ insertOrder \}/);
  assert.match(main, /archiveInsertOrder: insertOrder/);
  assert.match(main, /new DispatchModal\(this\.app, \{/);
  assert.match(main, /sessions: modalSessions/);
  assert.match(main, /initialDispatchMode: linkedSessionIds\.size > 0 \? "continue" : "new"/);
  assert.match(main, /confirmed\.dispatchMode/);
  assert.match(main, /confirmed\.resumeSessionId/);
});

test("Wave 3 wiring: organizer modes, date navigation and menubar flush are connected", async () => {
  const main = await mainSource();
  assert.match(main, /onOrganizeJournal: \(mode\) => this\.#organizeCurrentJournalLayout\(mode\)/);
  assert.match(main, /settings\.defaultOrganizeGroupMode \?\? "status"/);
  assert.match(main, /applyOrganizeJournalLayout\(this\.#v2Queue, this\.#v2TextPort, targetPath, \{\s*groupMode,/);
  assert.match(main, /onNavigateDate: \(target, current\) => this\.#navigatePlannerDate\(target, current\)/);
  assert.match(main, /#navigatePlannerDate\(target: -1 \| 1 \| "today", current: LogicalDate\)/);
  assert.match(main, /this\.#menubarBridge\?\.start\(\);\s*void this\.#menubarBridge\?\.flushNow\(undefined, \{ force: true \}\)/);
  assert.match(main, /getLocale: \(\) => this\.#requireMessages\(\)\.locale/);
  assert.match(main, /onFocusSession: \(sessionId\) => this\.#focusSessionInAgentDeck\(sessionId\)/);
});

test("Wave 3 wiring: editor right-click menu exposes status switch and archive", async () => {
  const main = await mainSource();
  const menu = await readFile("src/adapters/editor-menu.ts", "utf8");
  assert.match(main, /registerV2TaskEditorMenu\(\{/);
  assert.match(main, /titleSelectStatus: \(\) => this\.#requireMessages\(\)\.t\("planner", "v2\.menuSelectStatus"\)/);
  assert.match(main, /titleArchiveCompleted: \(\) => this\.#requireMessages\(\)\.t\("planner", "v2\.menuArchiveCompleted"\)/);
  assert.match(menu, /export function registerV2TaskEditorMenu/);
  assert.match(menu, /setIcon\("circle-dot"\)/);
  assert.match(menu, /setIcon\("archive"\)/);
});

test("Wave 3 wiring: terminal resume commands omit the answer prompt without breaking argv", () => {
  assert.deepEqual(buildAgentResumeOnlyInvocation("claude", "s-1").args, ["--resume", "s-1"]);
  assert.deepEqual(buildAgentResumeOnlyInvocation("qoder", "s-1").args, ["--resume", "s-1"]);
  assert.deepEqual(buildAgentResumeOnlyInvocation("codex", "s-1").args, ["exec", "resume", "s-1"]);
  assert.deepEqual(buildAgentResumeOnlyInvocation("opencode", "s-1").args, ["run", "--session", "s-1"]);
  assert.deepEqual(
    buildAgentResumeOnlyInvocation("deepseek-harness", "s-1").args,
    ["run", "--resume", "s-1"],
  );
  assert.deepEqual(
    buildAgentResumeOnlyInvocation("acp:custom", "s-1", undefined, {
      id: "acp:custom",
      displayName: "Custom",
      enabled: true,
      command: "custom-agent",
      args: ["--json"],
    }).args,
    ["--json", "--resume", "s-1"],
  );
});

test("Wave 3 wiring: archive insert order is honored by the pure archiver", () => {
  const source = [
    "- DONE @claude Fix groove ^b1",
    "  - ⏱ 09:00–09:30 · 共 30m",
    "- DONE @codex Polish deck ^b2",
    "  - ⏱ 10:00–10:20 · 共 20m",
    "",
  ].join("\n");
  // Modal preview runs against an empty in-memory archive and must not throw.
  const preview = archiveCompletedAiTasks(source, "2026-12-02", "", { insertOrder: "top" });
  assert.equal(preview.archivedCount, 2);
  const existing = [
    "# Archive",
    "",
    "## 2026-12-01 · 1 task · 10m · 1k tok",
    "- DONE Older task ^old",
    "",
  ].join("\n");
  const top = archiveCompletedAiTasks(source, "2026-12-02", existing, { insertOrder: "top" });
  const bottom = archiveCompletedAiTasks(source, "2026-12-02", existing, { insertOrder: "bottom" });
  assert.equal(top.archivedCount, 2);
  assert.equal(bottom.archivedCount, 2);
  assert.notEqual(top.nextArchiveMarkdown, bottom.nextArchiveMarkdown);
  assert.ok(
    top.nextArchiveMarkdown.indexOf("^b1") < top.nextArchiveMarkdown.indexOf("^old"),
    "top insert places the newest entry before the older one",
  );
  assert.ok(
    bottom.nextArchiveMarkdown.indexOf("^b1") > bottom.nextArchiveMarkdown.indexOf("^old"),
    "bottom insert appends after the older entry",
  );
});

test("Wave 3 i18n: shared Wave 2A catalogs have exact en/zh-CN key parity", () => {
  assert.deepEqual(Object.keys(enWave2aInline).sort(), Object.keys(zhCNWave2aInline).sort());
  assert.deepEqual(Object.keys(enWave2aDispatch).sort(), Object.keys(zhCNWave2aDispatch).sort());
  assert.deepEqual(Object.keys(enWave2aArchive).sort(), Object.keys(zhCNWave2aArchive).sort());
  assert.deepEqual(Object.keys(enAgentDeck).sort(), Object.keys(zhCNAgentDeck).sort());
  assert.deepEqual(Object.keys(enPlanner).sort(), Object.keys(zhCNPlanner).sort());
  assert.equal(enWave2aInline["stateMenuHint"].includes("选择"), false);
  assert.equal(zhCNWave2aInline["stateMenuHint"].includes("选择"), true);
  assert.equal(zhCNWave2aInline["dropMerge"], "松手合并到此任务");
  assert.equal(enWave2aDispatch["send"], "➤ Send");
  assert.equal(zhCNWave2aArchive["orderTop"], "顶部插入（最新在前）");
});

test("Wave 5 QA-P1-4: main wires humanBlocks and the Reading View deep-link handler", async () => {
  const main = await mainSource();
  assert.match(main, /humanBlocks: \(\) => this\.#collectTodayHumanBlocks\(\)/);
  assert.match(main, /#collectTodayHumanBlocks\(\): readonly SwimlaneHumanBlock\[\]/);
  assert.match(main, /this\.#pomodoroState\.completedArcs/);
  assert.match(main, /this\.#v2JournalDoc/);
  assert.match(main, /timing\.sessionLink !== undefined \|\| timing\.subagentId !== undefined/);
  assert.match(main, /createInlineWidgetsPostProcessor\(\{[\s\S]*?onOpenSessionLink/);
});

test("Wave 5 R-P2-2: status popover and record views receive onFocusSession", async () => {
  const main = await mainSource();
  const statusPopover = main.slice(main.indexOf("mountStatusBarPopover({"));
  assert.match(statusPopover.slice(0, 1200), /onFocusSession: \(sessionId\) =>/);
  const recordExtension = main.slice(main.indexOf("createRecordViewsExtension({"));
  assert.match(recordExtension.slice(0, 3000), /onFocusSession: \(sessionId\) =>/);
  assert.match(main, /createRecordViewsPostProcessor\([\s\S]*?\(sessionId\) => \{[\s\S]*?#focusSessionInAgentDeck\(sessionId\)/);
});
