import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_V2_SETTINGS,
  V2SettingsStore,
  validateV2Settings,
} from "../../../src/runtime/v2-settings.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";
import {
  applyArchiveCompletedAiTasks,
  applyOrganizeJournalLayout,
  confirmTaskUnderReview,
  insertOrUpdateTimingInMarkdown,
  normalizeFuzzyPriorityInMarkdown,
  updateTaskPriority,
  updateTaskStatus,
  writePomodoroTiming,
} from "../../../src/workspace/journal-writer.ts";

test("Pomodoro timing writeback defaults to non-destructive child block and supports inline-prefix mode", async () => {
  const initial = [
    "- DOING [#A] Refactor spiral 45m ^t1",
    "  - 🔗 [Claude](obsidian://spiral-day?session=s1)",
  ].join("\n");

  const port = new MemoryJournalTextPort({ "today.md": initial });
  const queue = new BlockWriteQueue();

  const res = await writePomodoroTiming(
    queue,
    port,
    "today.md",
    { blockId: "t1", lineNumber: 0 },
    "- ⏱ 10:00–10:25 · 共 25m",
    "child-block",
    600,
    625,
  );
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);

  const afterChild = port.snapshot("today.md")!;
  // Parent estimate `45m` must stay intact!
  assert.ok(afterChild.includes("- DOING [#A] Refactor spiral 45m ^t1"));
  assert.ok(afterChild.includes("  - ⏱ 10:00–10:25 · 共 25m"));

  // Second timing block appends right after first timing block
  const res2 = await writePomodoroTiming(
    queue,
    port,
    "today.md",
    { blockId: "t1", lineNumber: 0 },
    "- ⏱ 10:30–10:55 · 共 25m",
    "child-block",
    630,
    655,
  );
  assert.equal(res2.ok, true);
  const lines = port.snapshot("today.md")!.split("\n");
  assert.equal(lines[1], "  - ⏱ 10:00–10:25 · 共 25m");
  assert.equal(lines[2], "  - ⏱ 10:30–10:55 · 共 25m");
  assert.equal(lines[3], "  - 🔗 [Claude](obsidian://spiral-day?session=s1)");

  // Inline-prefix mode updates leading time range on parent line
  const inline = insertOrUpdateTimingInMarkdown(
    initial,
    { blockId: "t1" },
    "- ⏱ 10:00–10:25 · 共 25m",
    "inline-prefix",
    600,
    625,
  );
  assert.equal(inline.ok, true);
  assert.ok(inline.markdown.startsWith("- DOING 10:00-10:25 [#A] Refactor spiral 45m ^t1"));
});

test("TOREVIEW confirmation, status/priority updates, fuzzy normalization, organize, and archive work end-to-end", async () => {
  const daily = [
    "- TOREVIEW [#A] 审阅模块 50% @claude ^rev1",
    "  - ⏱ 14:00–14:25 · 共 25m",
    "- TODO [#C] 收尾文档 ^doc1",
    "- todo A 新主线任务",
  ].join("\n");

  const port = new MemoryJournalTextPort({ "2026-12-01.md": daily });
  const queue = new BlockWriteQueue();

  // Confirm TOREVIEW -> DONE HH:MM-HH:MM preserving title, manual 50%, priority, and ^rev1
  const confirmed = await confirmTaskUnderReview(
    queue,
    port,
    "2026-12-01.md",
    { blockId: "rev1" },
    14 * 60,
    14 * 60 + 25,
  );
  assert.equal(confirmed.ok, true);
  assert.ok(port.snapshot("2026-12-01.md")!.includes("- DONE 14:00-14:25 [#A] 审阅模块 50% @claude ^rev1"));

  // Update status & priority
  const statusRes = await updateTaskStatus(queue, port, "2026-12-01.md", { blockId: "doc1" }, "DOING");
  assert.equal(statusRes.ok, true);
  const prioRes = await updateTaskPriority(queue, port, "2026-12-01.md", { blockId: "doc1" }, "B");
  assert.equal(prioRes.ok, true);
  assert.ok(port.snapshot("2026-12-01.md")!.includes("- DOING [#B] 收尾文档 ^doc1"));

  // Fuzzy normalization helper
  const fuzzy = normalizeFuzzyPriorityInMarkdown(port.snapshot("2026-12-01.md")!, 3);
  assert.equal(fuzzy.ok, true);
  assert.equal(fuzzy.changed, true);
  assert.ok(fuzzy.markdown.includes("- TODO [#A] 新主线任务"));

  // Organize layout
  const org = await applyOrganizeJournalLayout(queue, port, "2026-12-01.md");
  assert.equal(org.ok, true);
  assert.equal(org.changed, true);
  assert.ok(port.snapshot("2026-12-01.md")!.includes("### 正在做"));
  assert.ok(port.snapshot("2026-12-01.md")!.includes("### 已完成"));

  // Archive completed AI tasks creates archive note first and strips from daily
  const arch = await applyArchiveCompletedAiTasks(
    queue,
    port,
    "2026-12-01.md",
    "AI 任务归档.md",
    "2026-12-01",
  );
  assert.equal(arch.ok, true);
  assert.equal(arch.archivedCount, 1);
  assert.equal(arch.totalMinutes, 25);
  assert.ok(port.snapshot("AI 任务归档.md")!.includes("^rev1"));
  assert.equal(port.snapshot("2026-12-01.md")!.includes("^rev1"), false);
});

test("validateV2Settings repairs invalid input safely and V2SettingsStore notifies subscribers", async () => {
  assert.deepEqual(validateV2Settings(undefined), { settings: DEFAULT_V2_SETTINGS, repaired: false });

  const repaired = validateV2Settings({
    schedulePreset: "invalid-preset",
    customStartHour: 20,
    customEndHour: 10, // <= startHour -> repaired
    dayCutoffHour: 99,
    defaultPomodoroMinutes: 0,
    timingWriteStyle: "broken",
    archiveNotePath: "   ",
  });
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.settings.schedulePreset, DEFAULT_V2_SETTINGS.schedulePreset);
  assert.equal(repaired.settings.customEndHour, 21);
  assert.equal(repaired.settings.dayCutoffHour, 4);
  assert.equal(repaired.settings.defaultPomodoroMinutes, 25);
  assert.equal(repaired.settings.timingWriteStyle, "child-block");
  assert.equal(repaired.settings.archiveNotePath, DEFAULT_V2_SETTINGS.archiveNotePath);

  const persisted: unknown[] = [];
  const store = new V2SettingsStore(undefined, async (next) => {
    persisted.push(next);
  });
  let notified = 0;
  const unsub = store.subscribe(() => {
    notified += 1;
  });
  await store.update({ defaultPomodoroMinutes: 45, timingWriteStyle: "inline-prefix" });
  assert.equal(store.settings.defaultPomodoroMinutes, 45);
  assert.equal(store.settings.timingWriteStyle, "inline-prefix");
  assert.equal(notified, 1);
  assert.equal(persisted.length, 1);
  unsub();
  store.dispose();
});

test("confirmTaskUnderReview folds live session links into a timing child and preserves subagent subtrees", async () => {
  const daily = [
    "- TOREVIEW [#A] 给读书笔记 App 加全文搜索 ^rev-fold",
    "  - 🔗 [Claude: 主会话](agent-deck://session/claude/sess_main)",
    "  - 🔗 子代理 `sub-7`",
    "  - DONE 19:52-19:57 🤖 扫描代码库 ^ad-sub",
    "    - ⏱ 19:52–19:57 · 共 5m · 42k tok · 子代理 `sub-7`",
    "  - ① **任务**：实现搜索；**结论**：单测全绿 12k tok",
  ].join("\n");

  const port = new MemoryJournalTextPort({ "2026-12-02.md": daily });
  const queue = new BlockWriteQueue();
  const confirmed = await confirmTaskUnderReview(
    queue,
    port,
    "2026-12-02.md",
    { blockId: "rev-fold" },
    19 * 60 + 50,
    20 * 60 + 40,
  );
  assert.equal(confirmed.ok, true);
  const folded = port.snapshot("2026-12-02.md")!;
  assert.ok(folded.includes("- DONE 19:50-20:40 [#A] 给读书笔记 App 加全文搜索 ^rev-fold"));
  assert.ok(
    folded.includes(
      "  - ⏱ 19:50–20:40 · 共 50m · 12k tok · [Claude](agent-deck://session/claude/sess_main)",
    ),
  );
  assert.equal(folded.includes("  - 🔗 [Claude: 主会话](agent-deck://session/claude/sess_main)"), false);
  // Subagent link and the completed indented subagent subtree stay intact.
  assert.ok(folded.includes("  - 🔗 子代理 `sub-7`"));
  assert.ok(folded.includes("  - DONE 19:52-19:57 🤖 扫描代码库 ^ad-sub"));
  assert.ok(folded.includes("    - ⏱ 19:52–19:57 · 共 5m · 42k tok · 子代理 `sub-7`"));
  // The first folded timing child sits directly under the confirmed task line.
  assert.equal(
    folded.split("\n")[1],
    "  - ⏱ 19:50–20:40 · 共 50m · 12k tok · [Claude](agent-deck://session/claude/sess_main)",
  );

  // Explicit opt-out keeps live links untouched.
  const keepPort = new MemoryJournalTextPort({
    "2026-12-02.md": [
      "- TOREVIEW 另一个任务 ^rev-keep",
      "  - 🔗 [Codex: 补单测](agent-deck://session/codex/sess_keep)",
    ].join("\n"),
  });
  const kept = await confirmTaskUnderReview(
    queue,
    keepPort,
    "2026-12-02.md",
    { blockId: "rev-keep" },
    21 * 60,
    21 * 60 + 25,
    { foldSessionLinks: false },
  );
  assert.equal(kept.ok, true);
  assert.ok(keepPort.snapshot("2026-12-02.md")!.includes("  - 🔗 [Codex: 补单测](agent-deck://session/codex/sess_keep)"));
  assert.equal(keepPort.snapshot("2026-12-02.md")!.includes("⏱"), false);
});

test("applyArchiveCompletedAiTasks honors insertOrder top with frontmatter/H1 preservation and ^blockId dedup", async () => {
  const archive = [
    "---",
    "title: AI Archive",
    "---",
    "",
    "# AI 协作归档日志",
    "",
    "## 2026-11-30 · 共 1 项 · 10m",
    "- DONE 10:00-10:10 旧任务 @codex ^old-1",
    "",
  ].join("\n");
  const daily = [
    "- DONE 19:50-20:40 新任务 @claude ^new-1",
    "  - ⏱ 19:50–20:40 · 共 50m · 734k tok · [Claude](agent-deck://session/claude/s1)",
  ].join("\n");

  const port = new MemoryJournalTextPort({ "2026-12-02.md": daily, "归档.md": archive });
  const queue = new BlockWriteQueue();
  const archived = await applyArchiveCompletedAiTasks(
    queue,
    port,
    "2026-12-02.md",
    "归档.md",
    "2026-12-02",
    { insertOrder: "top" },
  );
  assert.equal(archived.ok, true);
  assert.equal(archived.archivedCount, 1);
  assert.equal(archived.totalMinutes, 50);
  assert.equal(archived.totalTokens, 734_000);
  assert.deepEqual(archived.archivedBlockIds, ["new-1"]);

  const out = port.snapshot("归档.md")!;
  assert.ok(out.startsWith("---\ntitle: AI Archive\n---\n\n# AI 协作归档日志\n\n## 2026-12-02 · 共 1 项 · 50m · 734k tok\n"));
  assert.ok(out.indexOf("## 2026-12-02") < out.indexOf("## 2026-11-30"));
  assert.ok(out.includes("^new-1"));
  assert.equal(port.snapshot("2026-12-02.md"), "");

  // Re-running is idempotent and never duplicates the archived block.
  const retry = await applyArchiveCompletedAiTasks(
    queue,
    port,
    "2026-12-02.md",
    "归档.md",
    "2026-12-02",
    { insertOrder: "top" },
  );
  assert.equal(retry.ok, true);
  assert.equal(retry.archivedCount, 0);
  assert.equal(port.snapshot("归档.md"), out);
});

test("validateV2Settings defaults Wave 1A organizer, archive, notification, and link-click settings", () => {
  assert.equal(DEFAULT_V2_SETTINGS.archiveInsertOrder, "top");
  assert.equal(DEFAULT_V2_SETTINGS.notifyOnWaiting, true);
  assert.equal(DEFAULT_V2_SETTINGS.notifyOnReview, true);
  assert.equal(DEFAULT_V2_SETTINGS.sessionLinkClickAction, "deck");
  assert.equal(DEFAULT_V2_SETTINGS.defaultOrganizeGroupMode, "status");

  const repaired = validateV2Settings({
    archiveInsertOrder: "middle",
    notifyOnWaiting: "yes",
    notifyOnReview: 0,
    sessionLinkClickAction: "browser",
    defaultOrganizeGroupMode: "priority",
  });
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.settings.archiveInsertOrder, "top");
  assert.equal(repaired.settings.notifyOnWaiting, true);
  assert.equal(repaired.settings.notifyOnReview, true);
  assert.equal(repaired.settings.sessionLinkClickAction, "deck");
  assert.equal(repaired.settings.defaultOrganizeGroupMode, "status");

  const valid = validateV2Settings({
    archiveInsertOrder: "bottom",
    notifyOnWaiting: false,
    notifyOnReview: false,
    sessionLinkClickAction: "terminal-resume",
    defaultOrganizeGroupMode: "rounds",
  });
  assert.equal(valid.repaired, false);
  assert.equal(valid.settings.archiveInsertOrder, "bottom");
  assert.equal(valid.settings.notifyOnWaiting, false);
  assert.equal(valid.settings.notifyOnReview, false);
  assert.equal(valid.settings.sessionLinkClickAction, "terminal-resume");
  assert.equal(valid.settings.defaultOrganizeGroupMode, "rounds");
});
