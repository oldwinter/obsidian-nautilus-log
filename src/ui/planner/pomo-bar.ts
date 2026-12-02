import { formatDurationCompact, type PomodoroProjection } from "../../core/pomo-rail";
import { formatCompactTokens } from "../../core/spiral-v2";
import { formatClockHHMM } from "../../core/task-state";
import type {
  CollaborationDaySummary,
  JournalTaskNode,
  PackedInnerTrackSpan,
  PomodoroPreset,
} from "../../core/v2-types";
import type { Messages } from "../../i18n/types";
import { providerVisualMeta } from "./inner-tracks";

/**
 * Synthesizes a soft two-tone WebAudio completion chime without external audio assets.
 * Gracefully no-ops in headless/Node environments or when WebAudio is unavailable.
 */
export function playPomodoroChime(win?: Window | null): boolean {
  const host = (win ?? (typeof globalThis !== "undefined" ? globalThis : undefined)) as
    | (Record<string, unknown> & { AudioContext?: unknown; webkitAudioContext?: unknown })
    | undefined;
  const Ctor = (host?.AudioContext ?? host?.webkitAudioContext) as
    | (new () => {
        readonly currentTime: number;
        readonly destination: unknown;
        createOscillator(): {
          type: string;
          frequency: { setValueAtTime(value: number, time: number): void };
          connect(dest: unknown): void;
          start(time?: number): void;
          stop(time?: number): void;
          onended?: (() => void) | null;
        };
        createGain(): {
          gain: {
            setValueAtTime(value: number, time: number): void;
            exponentialRampToValueAtTime(value: number, time: number): void;
          };
          connect(dest: unknown): void;
        };
        close?(): Promise<void> | void;
      })
    | undefined;
  if (typeof Ctor !== "function") return false;
  try {
    const ctx = new Ctor();
    const now = ctx.currentTime;
    const notes = [523.25, 659.25]; // C5 -> E5 gentle chime
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.14);
      gain.gain.setValueAtTime(0.08, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      if (idx === notes.length - 1) {
        osc.onended = () => {
          try {
            void ctx.close?.();
          } catch {
            // ignore close failures in mock/legacy audio contexts
          }
        };
      }
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.36);
    });
    return true;
  } catch {
    return false;
  }
}

export interface V2HeaderStackOptions {
  readonly messages: Messages;
  readonly mainlineTasks: readonly JournalTaskNode[];
  readonly mainlineExceedsRecommended: boolean;
  readonly collaboration: CollaborationDaySummary;
  readonly pomodoro: PomodoroProjection;
  readonly defaultCustomMinutes: number;
  readonly onStartPomodoro?: (preset: PomodoroPreset, customMinutes?: number) => void;
  readonly onTogglePausePomodoro?: () => void;
  readonly onStopPomodoro?: () => void;
  readonly onJumpToLine?: (path: string, lineNumber: number) => void;
  readonly onSelectSession?: (span: PackedInnerTrackSpan) => void;
}

export interface RenderedV2HeaderStack {
  readonly element: HTMLElement;
  updateHoveredSpan(span: PackedInnerTrackSpan | null): void;
  updatePomodoroCountdown?(projection: PomodoroProjection): void;
  readonly cleanup: () => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

export function renderV2HeaderStack(
  doc: Document,
  options: V2HeaderStackOptions,
): RenderedV2HeaderStack {
  const stack = el(doc, "div", "spiral-day-v2__header-stack");
  const cleanups: Array<() => void> = [];
  const { messages } = options;

  // 1. Mainline [#A] Strip
  const mainlineStrip = el(doc, "div", "spiral-day-v2__mainline-strip");
  const doneMainlines = options.mainlineTasks.filter((t) => t.status === "DONE").length;
  const totalMainlines = options.mainlineTasks.length;
  const nextMainline = options.mainlineTasks.find((t) => t.status !== "DONE" && t.status !== "CANCELLED");

  const mainlineLabel = el(doc, "span", "spiral-day-v2__mainline-label");
  if (totalMainlines === 0) {
    mainlineLabel.textContent = messages.t("planner", "v2.mainlineEmpty");
  } else {
    mainlineLabel.textContent = messages.t("planner", "v2.mainlineProgress", {
      done: doneMainlines,
      total: totalMainlines,
    });
  }
  mainlineStrip.append(mainlineLabel);

  if (nextMainline) {
    const nextBtn = el(doc, "button", "spiral-day-v2__mainline-next");
    nextBtn.type = "button";
    const nextLabel = messages.t("planner", "v2.mainlineNext", { title: nextMainline.title });
    nextBtn.textContent = nextLabel;
    nextBtn.title = nextLabel;
    const onNextClick = (): void => {
      options.onJumpToLine?.(nextMainline.path, nextMainline.lineNumber);
    };
    nextBtn.addEventListener("click", onNextClick);
    cleanups.push(() => nextBtn.removeEventListener("click", onNextClick));
    mainlineStrip.append(nextBtn);
  }

  if (options.mainlineExceedsRecommended) {
    const warn = el(doc, "span", "spiral-day-v2__mainline-warn");
    warn.textContent = messages.t("planner", "v2.mainlineOverLimit");
    mainlineStrip.append(warn);
  }
  stack.append(mainlineStrip);

  // 2. AI Collaboration Summary Row (visible whenever minutes OR tokens exist — a token-only
  // session must not hide the strip)
  if (options.collaboration.dedupActiveMinutes > 0 || (options.collaboration.totalTokens ?? 0) > 0) {
    const collab = el(doc, "div", "spiral-day-v2__collab-strip");
    const summaryText = el(doc, "span", "spiral-day-v2__collab-summary");
    const durationText = formatDurationCompact(options.collaboration.dedupActiveMinutes);
    const tokensText = options.collaboration.totalTokens !== null
      ? `${formatCompactTokens(options.collaboration.totalTokens)} tok`
      : messages.t("planner", "v2.tokensUnavailable");
    summaryText.textContent = messages.t("planner", "v2.collabSummary", {
      duration: durationText,
      tokens: tokensText,
    });
    collab.append(summaryText);

    const swatches = el(doc, "span", "spiral-day-v2__collab-agents");
    for (const agent of options.collaboration.agents) {
      const meta = providerVisualMeta(agent.provider);
      const chip = el(doc, "span", "spiral-day-v2__collab-agent-chip");
      chip.dataset.provider = agent.provider;
      const bar = el(doc, "span", "spiral-day-v2__collab-agent-dash");
      bar.style.backgroundColor = `var(${meta.colorVar}, ${meta.fallbackColor})`;
      bar.setAttribute("aria-hidden", "true");
      const name = el(doc, "span", "spiral-day-v2__collab-agent-name");
      name.textContent = `${meta.label} ${formatDurationCompact(agent.activeMinutes)}`;
      chip.append(bar, name);
      swatches.append(chip);
    }
    collab.append(swatches);
    stack.append(collab);
  }

  // 3. Compact Pomodoro Preset / Active Countdown Bar
  const pomoBar = el(doc, "div", "spiral-day-v2__pomo-bar");
  pomoBar.dataset.active = String(options.pomodoro.active);
  pomoBar.dataset.paused = String(Boolean(options.pomodoro.paused));
  let activeCountdownEl: HTMLSpanElement | undefined;
  const formatActiveCountdownText = (pomo: PomodoroProjection): string => {
    const endLabel = pomo.plannedEndMinutesOfDay !== null
      ? formatClockHHMM(pomo.plannedEndMinutesOfDay)
      : "--:--";
    const taskPart = pomo.boundTask ? ` · ${pomo.boundTask.title}` : "";
    const prefix = pomo.paused ? "⏸" : "🍅";
    return `${prefix} ${pomo.countdownLabel} → ${endLabel}${taskPart}`;
  };

  if (options.pomodoro.active) {
    const status = el(doc, "span", "spiral-day-v2__pomo-countdown");
    status.textContent = formatActiveCountdownText(options.pomodoro);
    activeCountdownEl = status;
    pomoBar.append(status);

    if (options.pomodoro.overlappingFixedEvents.length > 0) {
      const overlap = el(doc, "span", "spiral-day-v2__pomo-overlap-badge");
      overlap.textContent = messages.t("planner", "v2.pomoOverlapWarning", {
        count: options.pomodoro.overlappingFixedEvents.length,
      });
      pomoBar.append(overlap);
    }

    const actions = el(doc, "div", "spiral-day-v2__pomo-actions");
    if (options.onTogglePausePomodoro) {
      const pauseBtn = el(doc, "button", "spiral-day-v2__pomo-btn spiral-day-v2__pomo-btn--pause");
      pauseBtn.type = "button";
      pauseBtn.dataset.pomoAction = options.pomodoro.paused ? "resume" : "pause";
      pauseBtn.textContent = messages.t(
        "planner",
        options.pomodoro.paused ? "v2.pomoResume" : "v2.pomoPause",
      );
      const onPauseToggle = (): void => options.onTogglePausePomodoro?.();
      pauseBtn.addEventListener("click", onPauseToggle);
      cleanups.push(() => pauseBtn.removeEventListener("click", onPauseToggle));
      actions.append(pauseBtn);
    }

    const stopBtn = el(doc, "button", "spiral-day-v2__pomo-btn spiral-day-v2__pomo-btn--stop");
    stopBtn.type = "button";
    stopBtn.dataset.pomoAction = "stop";
    stopBtn.textContent = messages.t("planner", "v2.pomoStop");
    const onStop = (): void => options.onStopPomodoro?.();
    stopBtn.addEventListener("click", onStop);
    cleanups.push(() => stopBtn.removeEventListener("click", onStop));
    actions.append(stopBtn);
    pomoBar.append(actions);
  } else {
    let selectedPreset: PomodoroPreset = 25;
    let customMinutes = options.defaultCustomMinutes;

    const icon = el(doc, "span", "spiral-day-v2__pomo-icon");
    icon.textContent = "🍅";
    icon.setAttribute("aria-hidden", "true");
    pomoBar.append(icon);

    const presetButtons: HTMLButtonElement[] = [];
    const customInput = el(doc, "input", "spiral-day-v2__pomo-custom-input");
    customInput.type = "number";
    customInput.min = "1";
    customInput.max = "180";
    customInput.value = String(customMinutes);
    customInput.hidden = true;
    customInput.setAttribute("aria-label", messages.t("planner", "v2.pomoCustomMinutes"));

    const syncPresetSelection = (): void => {
      for (const btn of presetButtons) {
        btn.dataset.selected = String(btn.dataset.preset === String(selectedPreset));
      }
      customInput.hidden = selectedPreset !== "custom";
    };

    const addPresetBtn = (preset: PomodoroPreset, label: string): void => {
      const btn = el(doc, "button", "spiral-day-v2__pomo-preset");
      btn.type = "button";
      btn.dataset.preset = String(preset);
      btn.textContent = label;
      const onClick = (): void => {
        selectedPreset = preset;
        syncPresetSelection();
        if (preset === "custom") customInput.focus();
      };
      btn.addEventListener("click", onClick);
      cleanups.push(() => btn.removeEventListener("click", onClick));
      presetButtons.push(btn);
      pomoBar.append(btn);
    };

    addPresetBtn(15, "15m");
    addPresetBtn(25, "25m");
    addPresetBtn("custom", messages.t("planner", "v2.pomoCustom"));
    pomoBar.append(customInput);

    const onInput = (): void => {
      const parsed = Number.parseInt(customInput.value, 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 180) customMinutes = parsed;
    };
    const onStart = (): void => {
      onInput();
      options.onStartPomodoro?.(selectedPreset, selectedPreset === "custom" ? customMinutes : undefined);
    };
    const onCustomKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Enter") {
        event.preventDefault();
        onStart();
      }
    };
    customInput.addEventListener("input", onInput);
    customInput.addEventListener("keydown", onCustomKeyDown);
    cleanups.push(() => {
      customInput.removeEventListener("input", onInput);
      customInput.removeEventListener("keydown", onCustomKeyDown);
    });

    const startBtn = el(doc, "button", "spiral-day-v2__pomo-btn spiral-day-v2__pomo-btn--start");
    startBtn.type = "button";
    startBtn.dataset.pomoAction = "start";
    startBtn.textContent = "▶";
    startBtn.setAttribute("aria-label", messages.t("planner", "v2.pomoStart"));
    startBtn.addEventListener("click", onStart);
    cleanups.push(() => startBtn.removeEventListener("click", onStart));
    pomoBar.append(startBtn);
    syncPresetSelection();
  }
  stack.append(pomoBar);

  // 4. Inner AI Track Hover Info Bar (hidden until a track is hovered/focused)
  const hoverBar = el(doc, "div", "spiral-day-v2__track-hover-bar");
  hoverBar.hidden = true;
  stack.append(hoverBar);

  let detailCleanup: (() => void) | undefined;
  const updateHoveredSpan = (span: PackedInnerTrackSpan | null): void => {
    detailCleanup?.();
    detailCleanup = undefined;
    hoverBar.replaceChildren();
    if (!span) {
      hoverBar.hidden = true;
      return;
    }
    hoverBar.hidden = false;
    const meta = providerVisualMeta(span.provider);
    const duration = Math.max(1, Math.round(span.endMinutes - span.startMinutes));
    const text = el(doc, "span", "spiral-day-v2__track-hover-text");
    text.textContent = `${formatClockHHMM(span.startMinutes)}–${formatClockHHMM(span.endMinutes)} · ${formatDurationCompact(duration)} · ${meta.label} · ${span.title}`;
    hoverBar.append(text);

    if (options.onSelectSession) {
      const detailBtn = el(doc, "button", "spiral-day-v2__track-detail-btn");
      detailBtn.type = "button";
      detailBtn.textContent = messages.t("planner", "v2.trackDetail");
      const onDetail = (): void => options.onSelectSession?.(span);
      detailBtn.addEventListener("click", onDetail);
      detailCleanup = () => detailBtn.removeEventListener("click", onDetail);
      hoverBar.append(detailBtn);
    }
  };

  return Object.freeze({
    element: stack,
    updateHoveredSpan,
    updatePomodoroCountdown: (nextPomo: PomodoroProjection) => {
      if (activeCountdownEl) {
        activeCountdownEl.textContent = formatActiveCountdownText(nextPomo);
      }
    },
    cleanup: () => {
      detailCleanup?.();
      detailCleanup = undefined;
      for (const fn of cleanups.splice(0)) fn();
    },
  });
}
