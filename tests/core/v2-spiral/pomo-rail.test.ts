import assert from "node:assert/strict";
import test from "node:test";

import {
  createIdlePomodoroState,
  formatCountdownMMSS,
  formatTimingChildLine,
  projectPomodoro,
  resolvePomodoroDuration,
  settlePomodoro,
  startPomodoro,
  switchPomodoroTask,
} from "../../../src/core/pomo-rail.ts";
import type { JournalFixedEvent, PomodoroBoundTask } from "../../../src/core/v2-types.ts";
import {
  createSpiralGeometry,
  innerTrackRadialOffset,
  pomodoroEndDotPoint,
  spiralArcLinePath,
} from "../../../src/ui/planner/geometry.ts";

test("pomodoro rail projects solid elapsed arc, dashed reserved arc, hollow dot, and overlap warning", () => {
  assert.equal(resolvePomodoroDuration(15), 15);
  assert.equal(resolvePomodoroDuration(25), 25);
  assert.equal(resolvePomodoroDuration("custom", 40), 40);
  assert.equal(resolvePomodoroDuration("custom", 999), 180);

  const idle = createIdlePomodoroState();
  const t0 = 1_700_000_000_000;
  const boundTask: PomodoroBoundTask = {
    id: "task-1",
    blockId: "blk-1",
    path: "2026-12-01.md",
    lineNumber: 4,
    title: "Refactor parser",
    estimateMinutes: 30,
  };
  const running = startPomodoro(idle, {
    preset: 25,
    startedAtEpochMs: t0,
    startMinutesOfDay: 10 * 60, // 10:00
    boundTask,
  });

  const fixedEvents: readonly JournalFixedEvent[] = [
    {
      id: "ev-1",
      path: "2026-12-01.md",
      lineNumber: 2,
      title: "1:1 Meeting",
      startMinutes: 10 * 60 + 20,
      endMinutes: 10 * 60 + 50,
      source: "journal",
      rawLine: "- 10:20-10:50 1:1 Meeting",
    },
  ];

  // After 10 minutes (10:10): solid 10:00..10:10, dashed 10:10..10:25, endDot 10:25, overlaps meeting!
  const proj = projectPomodoro(running, t0 + 10 * 60_000, fixedEvents, {
    startMinutes: 8 * 60,
    endMinutes: 23 * 60,
  });
  assert.equal(proj.active, true);
  assert.equal(proj.finished, false);
  assert.equal(proj.countdownLabel, "15:00");
  assert.deepEqual(proj.elapsedArc, { startMinutes: 600, endMinutes: 610 });
  assert.deepEqual(proj.reservedArc, { startMinutes: 610, endMinutes: 625 });
  assert.equal(proj.endDotMinute, 625);
  assert.equal(proj.overlappingFixedEvents.length, 1);
  assert.equal(proj.overlappingFixedEvents[0]!.title, "1:1 Meeting");

  // SVG outer-rim & inner-track geometry produce valid SVG paths and finite endpoints
  const geometry = createSpiralGeometry({ startMinutes: 8 * 60, endMinutes: 23 * 60 });
  const elapsedPath = spiralArcLinePath(600, 610, geometry, 12);
  assert.ok(elapsedPath.startsWith("M "));
  assert.ok(elapsedPath.includes(" L "));
  const endPt = pomodoroEndDotPoint(625, geometry);
  assert.ok(Number.isFinite(endPt.x) && Number.isFinite(endPt.y));
  const lane0 = innerTrackRadialOffset(0, 3, geometry);
  const lane1 = innerTrackRadialOffset(1, 3, geometry);
  assert.ok(lane1 < lane0 && lane0 < 0);
});

test("pomodoro settlement skips writeback under 1 min, writes back >= 1 min, and pauses previous on task switch", () => {
  const t0 = 1_700_000_000_000;
  const taskA: PomodoroBoundTask = { id: "a", path: "d.md", lineNumber: 1, title: "Task A" };
  const taskB: PomodoroBoundTask = { id: "b", path: "d.md", lineNumber: 2, title: "Task B" };

  const active = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: t0,
    startMinutesOfDay: 14 * 60,
    boundTask: taskA,
  });

  // Stop at 45 seconds -> shouldWriteBack = false, zero completed arcs
  const shortSettle = settlePomodoro(active, t0 + 45_000);
  assert.equal(shortSettle.shouldWriteBack, false);
  assert.equal(shortSettle.nextState.completedArcs.length, 0);

  // Stop at 18 minutes -> writes back `- ⏱ 14:00–14:18 · 共 18m` & keeps completed arc
  const validSettle = settlePomodoro(active, t0 + 18 * 60_000, "pomo-1");
  assert.equal(validSettle.shouldWriteBack, true);
  assert.equal(validSettle.timingChildLine, formatTimingChildLine(14 * 60, 14 * 60 + 18, 18));
  assert.equal(validSettle.timingChildLine, "- ⏱ 14:00–14:18 · 共 18m");
  assert.equal(validSettle.nextState.completedArcs.length, 1);

  // Switch task after 12 minutes -> settles Task A, starts Task B, signals pausePreviousTask = taskA
  const switched = switchPomodoroTask(
    active,
    { preset: 15, startedAtEpochMs: t0 + 12 * 60_000, startMinutesOfDay: 14 * 60 + 12, boundTask: taskB },
    t0 + 12 * 60_000,
  );
  assert.equal(switched.settlement.shouldWriteBack, true);
  assert.equal(switched.pausePreviousTask?.id, "a");
  assert.equal(switched.nextState.active, true);
  assert.equal(switched.nextState.boundTask?.id, "b");
  assert.equal(switched.nextState.completedArcs.length, 1);
  assert.equal(formatCountdownMMSS(61_000), "01:01");
});
