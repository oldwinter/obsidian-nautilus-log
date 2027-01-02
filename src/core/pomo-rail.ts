import { formatClockHHMM } from "./task-state";
import type {
  CompletedPomodoroArc,
  JournalFixedEvent,
  PomodoroBoundTask,
  PomodoroPreset,
  PomodoroReservationState,
} from "./v2-types";

export const MIN_POMODORO_MINUTES = 1;
export const MAX_POMODORO_MINUTES = 180;
export const MIN_SETTLE_ELAPSED_MS = 60_000;

export interface StartPomodoroInput {
  readonly preset: PomodoroPreset;
  readonly customMinutes?: number;
  readonly startedAtEpochMs: number;
  readonly startMinutesOfDay: number;
  readonly boundTask?: PomodoroBoundTask;
}

export interface PomodoroArcSegment {
  readonly startMinutes: number;
  readonly endMinutes: number;
}

export interface PomodoroProjection {
  readonly active: boolean;
  readonly paused?: boolean;
  readonly elapsedMs: number;
  readonly elapsedMinutes: number;
  readonly remainingMs: number;
  readonly remainingMinutes: number;
  readonly plannedDurationMinutes: number;
  readonly startMinutesOfDay: number | null;
  readonly currentMinutesOfDay: number | null;
  readonly plannedEndMinutesOfDay: number | null;
  readonly finished: boolean;
  readonly elapsedArc?: PomodoroArcSegment;
  readonly reservedArc?: PomodoroArcSegment;
  readonly endDotMinute?: number;
  readonly overlappingFixedEvents: readonly JournalFixedEvent[];
  readonly countdownLabel: string;
  readonly boundTask?: PomodoroBoundTask;
}

export interface PomodoroSettlementResult {
  readonly nextState: PomodoroReservationState;
  readonly shouldWriteBack: boolean;
  readonly elapsedMinutes: number;
  readonly startMinutes: number | null;
  readonly endMinutes: number | null;
  readonly timingChildLine?: string;
  readonly completedArc?: CompletedPomodoroArc;
  readonly settledBoundTask?: PomodoroBoundTask;
}

export function createIdlePomodoroState(
  completedArcs: readonly CompletedPomodoroArc[] = [],
): PomodoroReservationState {
  return Object.freeze({
    active: false,
    preset: 25,
    plannedDurationMinutes: 25,
    startedAtEpochMs: null,
    startMinutesOfDay: null,
    completedArcs: Object.freeze([...completedArcs]),
  });
}

export function resolvePomodoroDuration(
  preset: PomodoroPreset,
  customMinutes?: number,
): number {
  if (preset === 15 || preset === 25) return preset;
  const candidate = customMinutes ?? 25;
  if (!Number.isFinite(candidate)) return 25;
  return Math.min(MAX_POMODORO_MINUTES, Math.max(MIN_POMODORO_MINUTES, Math.round(candidate)));
}

export function startPomodoro(
  previous: PomodoroReservationState,
  input: StartPomodoroInput,
): PomodoroReservationState {
  if (!Number.isFinite(input.startedAtEpochMs) || !Number.isFinite(input.startMinutesOfDay)) {
    throw new RangeError("Pomodoro start timestamps must be finite");
  }
  const plannedDurationMinutes = resolvePomodoroDuration(input.preset, input.customMinutes);
  return Object.freeze({
    active: true,
    preset: input.preset,
    plannedDurationMinutes,
    startedAtEpochMs: input.startedAtEpochMs,
    startMinutesOfDay: input.startMinutesOfDay,
    paused: false,
    pausedAtEpochMs: null,
    pausedAccumulatedMs: 0,
    ...(input.boundTask ? { boundTask: Object.freeze({ ...input.boundTask }) } : {}),
    completedArcs: previous.completedArcs,
  });
}

export function pausePomodoro(
  state: PomodoroReservationState,
  nowEpochMs: number,
): PomodoroReservationState {
  if (!state.active || state.paused || !Number.isFinite(nowEpochMs)) return state;
  return Object.freeze({
    ...state,
    paused: true,
    pausedAtEpochMs: nowEpochMs,
    pausedAccumulatedMs: state.pausedAccumulatedMs ?? 0,
  });
}

export function resumePomodoro(
  state: PomodoroReservationState,
  nowEpochMs: number,
): PomodoroReservationState {
  if (!state.active || !state.paused || !Number.isFinite(nowEpochMs)) return state;
  const pausedDelta = state.pausedAtEpochMs != null
    ? Math.max(0, nowEpochMs - state.pausedAtEpochMs)
    : 0;
  return Object.freeze({
    ...state,
    paused: false,
    pausedAtEpochMs: null,
    pausedAccumulatedMs: (state.pausedAccumulatedMs ?? 0) + pausedDelta,
  });
}

function effectivePausedMs(state: PomodoroReservationState, nowEpochMs: number): number {
  const accumulated = state.pausedAccumulatedMs ?? 0;
  if (state.paused && state.pausedAtEpochMs != null) {
    return accumulated + Math.max(0, nowEpochMs - state.pausedAtEpochMs);
  }
  return accumulated;
}

export function formatCountdownMMSS(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatDurationCompact(minutes: number): string {
  const rounded = Math.max(0, Math.round(minutes));
  const hours = Math.floor(rounded / 60);
  const mins = rounded % 60;
  if (hours > 0 && mins > 0) return `${hours}h${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${mins}m`;
}

export function formatTimingChildLine(
  startMinutes: number,
  endMinutes: number,
  durationMinutes: number,
): string {
  return `- ⏱ ${formatClockHHMM(startMinutes)}–${formatClockHHMM(endMinutes)} · 共 ${formatDurationCompact(durationMinutes)}`;
}

/**
 * Projects live outer-rim Pomodoro geometry:
 * - Solid arc: [startMinutesOfDay, currentMinutesOfDay] (fulfilled focus)
 * - Dashed arc: [currentMinutesOfDay, plannedEndMinutesOfDay] (reserved remaining focus)
 * - Hollow end dot: plannedEndMinutesOfDay
 * - Overlap check: detects fixed events intersecting [start, plannedEnd] without displacing internal schedule.
 */
export function projectPomodoro(
  state: PomodoroReservationState,
  nowEpochMs: number,
  fixedEvents: readonly JournalFixedEvent[] = [],
  bounds?: Readonly<{ startMinutes: number; endMinutes: number }>,
): PomodoroProjection {
  if (!state.active || state.startedAtEpochMs === null || state.startMinutesOfDay === null) {
    return Object.freeze({
      active: false,
      paused: false,
      elapsedMs: 0,
      elapsedMinutes: 0,
      remainingMs: 0,
      remainingMinutes: 0,
      plannedDurationMinutes: state.plannedDurationMinutes,
      startMinutesOfDay: null,
      currentMinutesOfDay: null,
      plannedEndMinutesOfDay: null,
      finished: false,
      overlappingFixedEvents: Object.freeze([]),
      countdownLabel: "00:00",
    });
  }

  const paused = Boolean(state.paused);
  const pausedMs = effectivePausedMs(state, nowEpochMs);
  const totalMs = state.plannedDurationMinutes * 60_000;
  const elapsedMs = Math.max(0, nowEpochMs - state.startedAtEpochMs - pausedMs);
  const clampedElapsedMs = Math.min(totalMs, elapsedMs);
  const remainingMs = Math.max(0, totalMs - elapsedMs);
  const elapsedMinutes = clampedElapsedMs / 60_000;
  const remainingMinutes = remainingMs / 60_000;
  const startMinutesOfDay = state.startMinutesOfDay;
  const plannedEndMinutesOfDay = startMinutesOfDay + state.plannedDurationMinutes + pausedMs / 60_000;
  const currentMinutesOfDay = Math.min(plannedEndMinutesOfDay, startMinutesOfDay + elapsedMinutes);
  const reservedEndMinute = currentMinutesOfDay + remainingMinutes;
  const finished = !paused && elapsedMs >= totalMs;

  const clipStart = bounds?.startMinutes ?? 0;
  const clipEnd = bounds?.endMinutes ?? 24 * 60;

  const elapsedStart = Math.max(clipStart, startMinutesOfDay);
  const elapsedEnd = Math.min(clipEnd, currentMinutesOfDay);
  const elapsedArc = elapsedEnd > elapsedStart
    ? Object.freeze({ startMinutes: elapsedStart, endMinutes: elapsedEnd })
    : undefined;

  const reservedStart = Math.max(clipStart, currentMinutesOfDay);
  const reservedEnd = Math.min(clipEnd, reservedEndMinute);
  const reservedArc = reservedEnd > reservedStart
    ? Object.freeze({ startMinutes: reservedStart, endMinutes: reservedEnd })
    : undefined;

  const endDotMinute = reservedEndMinute >= clipStart && reservedEndMinute <= clipEnd
    ? reservedEndMinute
    : undefined;

  const overlappingFixedEvents = fixedEvents.filter(
    (event) =>
      event.status !== "DONE"
      && event.status !== "CANCELLED"
      && event.startMinutes < plannedEndMinutesOfDay
      && event.endMinutes > startMinutesOfDay,
  );

  return Object.freeze({
    active: true,
    paused,
    elapsedMs,
    elapsedMinutes,
    remainingMs,
    remainingMinutes,
    plannedDurationMinutes: state.plannedDurationMinutes,
    startMinutesOfDay,
    currentMinutesOfDay,
    plannedEndMinutesOfDay,
    finished,
    ...(elapsedArc ? { elapsedArc } : {}),
    ...(reservedArc ? { reservedArc } : {}),
    ...(endDotMinute !== undefined ? { endDotMinute } : {}),
    overlappingFixedEvents: Object.freeze(overlappingFixedEvents),
    countdownLabel: formatCountdownMMSS(remainingMs),
    ...(state.boundTask ? { boundTask: state.boundTask } : {}),
  });
}

/**
 * Settles an active Pomodoro upon natural completion or early stop.
 * Writes back `- ⏱ HH:MM–HH:MM · 共 Xm` and records a completed subtle outer arc if elapsed >= 1 min.
 */
export function settlePomodoro(
  state: PomodoroReservationState,
  stoppedAtEpochMs: number,
  arcId?: string,
): PomodoroSettlementResult {
  if (!state.active || state.startedAtEpochMs === null || state.startMinutesOfDay === null) {
    return Object.freeze({
      nextState: createIdlePomodoroState(state.completedArcs),
      shouldWriteBack: false,
      elapsedMinutes: 0,
      startMinutes: null,
      endMinutes: null,
    });
  }

  const rawElapsedMs = Math.max(
    0,
    stoppedAtEpochMs - state.startedAtEpochMs - effectivePausedMs(state, stoppedAtEpochMs),
  );
  const shouldWriteBack = rawElapsedMs >= MIN_SETTLE_ELAPSED_MS;
  const elapsedMinutes = Math.max(1, Math.round(rawElapsedMs / 60_000));
  const startMinutes = Math.floor(state.startMinutesOfDay);
  const endMinutes = startMinutes + elapsedMinutes;

  if (!shouldWriteBack) {
    return Object.freeze({
      nextState: createIdlePomodoroState(state.completedArcs),
      shouldWriteBack: false,
      elapsedMinutes: 0,
      startMinutes,
      endMinutes: startMinutes,
      ...(state.boundTask ? { settledBoundTask: state.boundTask } : {}),
    });
  }

  const completedArc: CompletedPomodoroArc = Object.freeze({
    id: arcId ?? `pomo-${state.startedAtEpochMs}`,
    startMinutes,
    endMinutes,
    durationMinutes: elapsedMinutes,
    ...(state.boundTask ? { boundTaskTitle: state.boundTask.title, boundTaskId: state.boundTask.id } : {}),
  });

  const nextState = createIdlePomodoroState([...state.completedArcs, completedArc]);
  return Object.freeze({
    nextState,
    shouldWriteBack: true,
    elapsedMinutes,
    startMinutes,
    endMinutes,
    timingChildLine: formatTimingChildLine(startMinutes, endMinutes, elapsedMinutes),
    completedArc,
    ...(state.boundTask ? { settledBoundTask: state.boundTask } : {}),
  });
}

export interface PomodoroSwitchResult {
  readonly settlement: PomodoroSettlementResult;
  readonly nextState: PomodoroReservationState;
  readonly pausePreviousTask?: PomodoroBoundTask;
}

/**
 * Switches an active Pomodoro onto a new task: settles the prior focus block first
 * and signals the caller to pause the previous bound task cleanly.
 */
export function switchPomodoroTask(
  current: PomodoroReservationState,
  nextInput: StartPomodoroInput,
  nowEpochMs: number,
): PomodoroSwitchResult {
  const previousBound = current.active ? current.boundTask : undefined;
  const settlement = settlePomodoro(current, nowEpochMs);
  const nextState = startPomodoro(settlement.nextState, nextInput);
  const differentTask =
    previousBound !== undefined
    && previousBound.id !== nextInput.boundTask?.id;
  return Object.freeze({
    settlement,
    nextState,
    ...(differentTask && previousBound ? { pausePreviousTask: previousBound } : {}),
  });
}
