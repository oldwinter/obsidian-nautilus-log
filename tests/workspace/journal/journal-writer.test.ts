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
