import type { PluginDataDocument, PluginDataSnapshot, PluginDataStore } from "../plugin-data";

export type PomoStore = Pick<PluginDataStore, "data" | "update">;

export interface PomoProjection {
  readonly taskStartEpochMs: number | null;
  readonly standaloneStartEpochMs: number | null;
  readonly elapsedMs: number;
  readonly overThreshold: boolean;
}

function elapsed(nowEpochMs: number, startEpochMs: number | null): number {
  if (!Number.isFinite(nowEpochMs)) throw new TypeError("POMO time must be finite");
  return startEpochMs === null ? 0 : Math.max(0, nowEpochMs - startEpochMs);
}

function samePomo(
  current: PluginDataDocument,
  taskPomoStartEpochMs: number | null,
  standalonePomoStartEpochMs: number | null,
): boolean {
  return current.taskPomoStartEpochMs === taskPomoStartEpochMs
    && current.standalonePomoStartEpochMs === standalonePomoStartEpochMs;
}

export class PomoController {
  readonly #store: PomoStore;

  constructor(store: PomoStore) {
    this.#store = store;
  }

  project(hasRunningClock: boolean, nowEpochMs: number, thresholdMinutes: number): PomoProjection {
    if (!Number.isFinite(thresholdMinutes) || thresholdMinutes < 0) {
      throw new RangeError("POMO threshold must be finite and nonnegative");
    }
    const taskStartEpochMs = hasRunningClock ? this.#store.data.taskPomoStartEpochMs : null;
    const standaloneStartEpochMs = hasRunningClock ? null : this.#store.data.standalonePomoStartEpochMs;
    const activeStart = taskStartEpochMs ?? standaloneStartEpochMs;
    const elapsedMs = elapsed(nowEpochMs, activeStart);
    return Object.freeze({
      taskStartEpochMs,
      standaloneStartEpochMs,
      elapsedMs,
      overThreshold: activeStart !== null
        && elapsedMs >= thresholdMinutes * 60_000,
    });
  }

  restore(
    runningClockStartEpochMs?: number,
    maximumStartEpochMs?: number,
  ): Promise<PluginDataSnapshot | undefined> {
    return this.#update((current) => {
      const persistedTask = maximumStartEpochMs !== undefined
        && current.taskPomoStartEpochMs !== null
        && current.taskPomoStartEpochMs > maximumStartEpochMs
        ? null
        : current.taskPomoStartEpochMs;
      const task = runningClockStartEpochMs === undefined
        ? null
        : persistedTask ?? runningClockStartEpochMs;
      const standalone = runningClockStartEpochMs === undefined
        ? current.standalonePomoStartEpochMs
        : null;
      return { task, standalone };
    });
  }

  startStandalone(nowEpochMs: number, hasRunningClock: boolean): Promise<PluginDataSnapshot | undefined> {
    if (!Number.isFinite(nowEpochMs)) throw new TypeError("POMO start must be finite");
    if (hasRunningClock) return Promise.resolve(undefined);
    return this.#update((current) => (
      current.standalonePomoStartEpochMs !== null
        ? undefined
        : { task: null, standalone: nowEpochMs }
    ));
  }

  stopStandalone(): Promise<PluginDataSnapshot | undefined> {
    return this.#update((current) => ({
      task: current.taskPomoStartEpochMs,
      standalone: null,
    }));
  }

  afterClockIn(nowEpochMs: number): Promise<PluginDataSnapshot | undefined> {
    if (!Number.isFinite(nowEpochMs)) throw new TypeError("POMO start must be finite");
    return this.#update((current) => ({
      task: current.taskPomoStartEpochMs ?? nowEpochMs,
      standalone: null,
    }));
  }

  rebaseStandalone(startEpochMs: number): Promise<PluginDataSnapshot | undefined> {
    if (!Number.isFinite(startEpochMs)) throw new TypeError("POMO start must be finite");
    return this.#update((current) => (
      current.standalonePomoStartEpochMs === null
        ? undefined
        : { task: null, standalone: startEpochMs }
    ));
  }

  clearTask(): Promise<PluginDataSnapshot | undefined> {
    return this.#update((current) => ({
      task: null,
      standalone: current.standalonePomoStartEpochMs,
    }));
  }

  clearAll(): Promise<PluginDataSnapshot | undefined> {
    return this.#update(() => ({ task: null, standalone: null }));
  }

  async #update(
    compute: (current: PluginDataDocument) => {
      readonly task: number | null;
      readonly standalone: number | null;
    } | undefined,
  ): Promise<PluginDataSnapshot | undefined> {
    const preflight = compute(this.#store.data);
    if (!preflight || samePomo(this.#store.data, preflight.task, preflight.standalone)) {
      return undefined;
    }
    let mutated = false;
    const snapshot = await this.#store.update((current) => {
      const next = compute(current);
      if (!next || samePomo(current, next.task, next.standalone)) return current;
      mutated = true;
      return {
        ...current,
        taskPomoStartEpochMs: next.task,
        standalonePomoStartEpochMs: next.standalone,
      };
    });
    return mutated ? snapshot : undefined;
  }
}
