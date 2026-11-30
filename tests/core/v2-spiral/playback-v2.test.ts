import assert from "node:assert/strict";
import test from "node:test";

import {
  PLANNER_PLAYBACK_DURATION_MILLISECONDS,
  createPlannerPlayback,
  type PlannerAnimationScheduler,
  type PlannerPlaybackFrame,
} from "../../../src/ui/planner/playback.ts";

function fakeScheduler() {
  let now = 1_000;
  let seq = 0;
  const callbacks = new Map<number, () => void>();
  const scheduler: PlannerAnimationScheduler = {
    now: () => now,
    requestFrame(cb) {
      seq += 1;
      callbacks.set(seq, cb);
      return seq;
    },
    cancelFrame(handle) {
      callbacks.delete(handle);
    },
  };
  return {
    scheduler,
    step(ms: number) {
      now += ms;
      const pending = [...callbacks.values()];
      callbacks.clear();
      for (const cb of pending) cb();
    },
    pending: () => callbacks.size,
  };
}

test("v2 playback supports 2x speed, mid-run speed changes without jump, pause/resume, and timeline seek scrubber", () => {
  const clock = fakeScheduler();
  const frames: PlannerPlaybackFrame[] = [];
  const finishes: string[] = [];
  const playback = createPlannerPlayback({
    scheduler: clock.scheduler,
    speed: 2,
    onFrame: (frame) => frames.push(frame),
    onFinish: (reason) => finishes.push(reason),
  });

  assert.equal(playback.speed, 2);
  assert.equal(playback.start({ startMinutes: 480, endMinutes: 1380 }), true);
  assert.equal(frames.at(-1)?.progress, 0);

  // At 2x speed, 1500ms wall-time = 3000ms playback progress = 0.5
  clock.step(PLANNER_PLAYBACK_DURATION_MILLISECONDS / 4);
  assert.equal(frames.at(-1)?.progress, 0.5);
  assert.equal(frames.at(-1)?.minute, 930);

  // Pause freezes progress and cancels scheduled frame
  assert.equal(playback.pause(), true);
  assert.equal(playback.paused, true);
  assert.equal(clock.pending(), 0);
  clock.step(5_000);
  assert.equal(frames.at(-1)?.progress, 0.5);

  // Seek while paused jumps cleanly to 0.25 without completing
  assert.equal(playback.seekProgress(0.25), true);
  assert.equal(frames.at(-1)?.progress, 0.25);
  assert.equal(playback.running, true);
  assert.equal(playback.paused, true);

  // Switch to 1x speed and resume; advancing 75% of 6s completes cleanly
  playback.setSpeed(1);
  assert.equal(playback.speed, 1);
  assert.equal(playback.resume(), true);
  assert.equal(playback.paused, false);
  assert.equal(clock.pending(), 1);

  clock.step(PLANNER_PLAYBACK_DURATION_MILLISECONDS * 0.75);
  assert.equal(frames.at(-1)?.progress, 1);
  assert.deepEqual(finishes, ["completed"]);
  assert.equal(playback.running, false);
});
