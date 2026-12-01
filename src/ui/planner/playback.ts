export const PLANNER_PLAYBACK_DURATION_MILLISECONDS = 6_000;

export type PlannerPlaybackSpeed = 1 | 2;

export interface PlannerPlaybackBounds {
  readonly endMinutes: number;
  readonly startMinutes: number;
}

export interface PlannerPlaybackFrame {
  readonly elapsedMilliseconds: number;
  readonly minute: number;
  readonly progress: number;
}

export type PlannerPlaybackFinishReason = "cancelled" | "completed" | "hidden";

export interface PlannerAnimationScheduler {
  now(): number;
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
}

export interface PlannerPlaybackOptions {
  readonly scheduler?: PlannerAnimationScheduler;
  readonly reducedMotion?: boolean;
  readonly speed?: PlannerPlaybackSpeed;
  readonly onFinish?: (reason: PlannerPlaybackFinishReason) => void;
  readonly onFrame: (frame: PlannerPlaybackFrame) => void;
  readonly onStart?: () => void;
}

export interface PlannerPlaybackController {
  readonly running: boolean;
  readonly paused: boolean;
  readonly speed: PlannerPlaybackSpeed;
  readonly reducedMotion: boolean;
  start(bounds: PlannerPlaybackBounds): boolean;
  pause(): boolean;
  resume(): boolean;
  setSpeed(speed: PlannerPlaybackSpeed): void;
  seekProgress(progress: number): boolean;
  cancel(reason?: PlannerPlaybackFinishReason): boolean;
  setReducedMotion(reducedMotion: boolean): void;
  setVisible(visible: boolean): void;
  destroy(): void;
}

function browserScheduler(): PlannerAnimationScheduler {
  return Object.freeze({
    now: () => performance.now(),
    requestFrame: (callback: () => void) => requestAnimationFrame(callback),
    cancelFrame: (handle: number) => cancelAnimationFrame(handle),
  });
}

function validateBounds(bounds: PlannerPlaybackBounds): PlannerPlaybackBounds {
  if (!Number.isFinite(bounds.startMinutes) || !Number.isFinite(bounds.endMinutes)
    || bounds.startMinutes < 0 || bounds.endMinutes > 28 * 60
    || bounds.endMinutes <= bounds.startMinutes
    || bounds.endMinutes - bounds.startMinutes > 24 * 60) {
    throw new RangeError("Planner playback requires valid same-day bounds");
  }
  return Object.freeze({ ...bounds });
}

export function createPlannerPlayback(options: PlannerPlaybackOptions): PlannerPlaybackController {
  const scheduler = options.scheduler ?? browserScheduler();
  let reducedMotion = options.reducedMotion ?? false;
  let speed: PlannerPlaybackSpeed = options.speed === 2 ? 2 : 1;
  let visible = true;
  let destroyed = false;
  let paused = false;
  let anchorTime: number | null = null;
  let accumulatedElapsed = 0;
  let bounds: PlannerPlaybackBounds | null = null;
  let frameHandle: number | null = null;
  let runSequence = 0;
  let activeRun = 0;

  const running = (): boolean => bounds !== null && activeRun !== 0;
  const clearFrame = (): void => {
    if (frameHandle === null) return;
    const handle = frameHandle;
    frameHandle = null;
    scheduler.cancelFrame(handle);
  };
  const frameFor = (
    activeBounds: PlannerPlaybackBounds,
    progress: number,
    elapsedMilliseconds: number,
  ): PlannerPlaybackFrame => {
    return Object.freeze({
      elapsedMilliseconds,
      minute: activeBounds.startMinutes
        + (activeBounds.endMinutes - activeBounds.startMinutes) * progress,
      progress,
    });
  };
  const finish = (reason: PlannerPlaybackFinishReason): boolean => {
    if (!running()) return false;
    const handle = frameHandle;
    frameHandle = null;
    anchorTime = null;
    accumulatedElapsed = 0;
    paused = false;
    bounds = null;
    activeRun = 0;
    if (handle !== null) scheduler.cancelFrame(handle);
    options.onFinish?.(reason);
    return true;
  };
  const isActiveRun = (
    run: number,
    activeBounds: PlannerPlaybackBounds,
  ): boolean => !destroyed && visible && activeRun === run && bounds === activeBounds;
  const scheduleNextFrame = (run: number, activeBounds: PlannerPlaybackBounds): void => {
    const handle = scheduler.requestFrame(() => tick(run));
    if (!isActiveRun(run, activeBounds) || paused) {
      scheduler.cancelFrame(handle);
      return;
    }
    frameHandle = handle;
  };
  const tick = (run: number): void => {
    frameHandle = null;
    if (destroyed || !visible || paused || activeRun !== run || anchorTime === null || bounds === null) return;
    const activeBounds = bounds;
    const previousAnchor = anchorTime;
    const currentTime = scheduler.now();
    if (!isActiveRun(run, activeBounds) || paused) return;
    const delta = Math.max(0, currentTime - previousAnchor);
    accumulatedElapsed += delta * speed;
    anchorTime = currentTime;
    const elapsed = accumulatedElapsed;
    const progress = Math.min(1, elapsed / PLANNER_PLAYBACK_DURATION_MILLISECONDS);
    options.onFrame(frameFor(activeBounds, progress, elapsed));
    if (!isActiveRun(run, activeBounds) || paused) return;
    if (progress >= 1) {
      finish("completed");
      return;
    }
    scheduleNextFrame(run, activeBounds);
  };
  const finishReducedMotion = (
    run: number,
    activeBounds: PlannerPlaybackBounds,
  ): void => {
    options.onFrame(frameFor(activeBounds, 1, 0));
    if (!isActiveRun(run, activeBounds)) return;
    finish("completed");
  };

  return Object.freeze({
    get running() {
      return running();
    },
    get paused() {
      return paused;
    },
    get speed() {
      return speed;
    },
    get reducedMotion() {
      return reducedMotion;
    },
    start(nextBounds: PlannerPlaybackBounds) {
      if (destroyed || !visible || running()) return false;
      const activeBounds = validateBounds(nextBounds);
      runSequence += 1;
      activeRun = runSequence;
      const run = activeRun;
      bounds = activeBounds;
      paused = false;
      accumulatedElapsed = 0;
      anchorTime = 0;
      const startTime = scheduler.now();
      if (!isActiveRun(run, activeBounds)) return true;
      anchorTime = startTime;
      options.onStart?.();
      if (!isActiveRun(run, activeBounds)) return true;
      options.onFrame(frameFor(activeBounds, 0, 0));
      if (!isActiveRun(run, activeBounds)) return true;
      if (reducedMotion) {
        finishReducedMotion(run, activeBounds);
      } else if (!paused) {
        scheduleNextFrame(run, activeBounds);
      }
      return true;
    },
    pause() {
      if (destroyed || !running() || paused || bounds === null || anchorTime === null) return false;
      const run = activeRun;
      const activeBounds = bounds;
      const currentTime = scheduler.now();
      if (!isActiveRun(run, activeBounds)) return false;
      accumulatedElapsed += Math.max(0, currentTime - anchorTime) * speed;
      anchorTime = currentTime;
      paused = true;
      clearFrame();
      return true;
    },
    resume() {
      if (destroyed || !visible || !running() || !paused || bounds === null) return false;
      const run = activeRun;
      const activeBounds = bounds;
      const currentTime = scheduler.now();
      if (!isActiveRun(run, activeBounds)) return false;
      paused = false;
      anchorTime = currentTime;
      if (reducedMotion) {
        finishReducedMotion(run, activeBounds);
      } else {
        scheduleNextFrame(run, activeBounds);
      }
      return true;
    },
    setSpeed(nextSpeed: PlannerPlaybackSpeed) {
      const normalized: PlannerPlaybackSpeed = nextSpeed === 2 ? 2 : 1;
      if (destroyed || normalized === speed) return;
      if (running() && !paused && bounds !== null && anchorTime !== null) {
        const run = activeRun;
        const activeBounds = bounds;
        const currentTime = scheduler.now();
        if (!isActiveRun(run, activeBounds)) return;
        accumulatedElapsed += Math.max(0, currentTime - anchorTime) * speed;
        anchorTime = currentTime;
      }
      speed = normalized;
    },
    seekProgress(targetProgress: number) {
      if (destroyed || !running() || bounds === null || !Number.isFinite(targetProgress)) return false;
      const run = activeRun;
      const activeBounds = bounds;
      const clamped = Math.max(0, Math.min(1, targetProgress));
      const currentTime = scheduler.now();
      if (!isActiveRun(run, activeBounds)) return false;
      accumulatedElapsed = clamped * PLANNER_PLAYBACK_DURATION_MILLISECONDS;
      anchorTime = currentTime;
      options.onFrame(frameFor(activeBounds, clamped, accumulatedElapsed));
      if (!isActiveRun(run, activeBounds)) return true;
      if (!paused && clamped >= 1) {
        finish("completed");
      }
      return true;
    },
    cancel(reason: PlannerPlaybackFinishReason = "cancelled") {
      return finish(reason);
    },
    setReducedMotion(next: boolean) {
      if (destroyed || next === reducedMotion) return;
      reducedMotion = next;
      if (reducedMotion && running() && bounds !== null) {
        finishReducedMotion(activeRun, bounds);
      }
    },
    setVisible(next: boolean) {
      if (destroyed || next === visible) return;
      visible = next;
      if (!visible) finish("hidden");
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      finish("cancelled");
      clearFrame();
    },
  });
}
