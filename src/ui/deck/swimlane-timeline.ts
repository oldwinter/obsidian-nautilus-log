import type { SwimlaneSegment, SwimlaneTrack } from "../../core/metrics";
import { formatMetricTokens } from "../../core/metrics";
import { formatDurationCompact } from "../../core/pomo-rail";
import { enAgentDeck } from "../../i18n/locales/en/agent-deck";
import { zhCNAgentDeck } from "../../i18n/locales/zh-CN/agent-deck";
import { createMessages, defineLocaleNamespace } from "../../i18n/resolver";
import { providerVisualMeta } from "../planner/inner-tracks";

const agentDeckLocaleNamespace = defineLocaleNamespace("agentDeck", enAgentDeck, zhCNAgentDeck);
interface AgentDeckUiMessages {
  t(
    namespace: "agentDeck",
    key: "swimlane.title" | "swimlane.empty" | "swimlane.human" | "swimlane.now",
  ): string;
}
function agentDeckUiMessages(locale: string | undefined): AgentDeckUiMessages {
  return createMessages({
    locale: locale ?? "zh-CN",
    namespaces: { agentDeck: agentDeckLocaleNamespace },
  }) as unknown as AgentDeckUiMessages;
}

const SWIMLANE_TICK_STEP_MINUTES = 6 * 60;

export interface SwimlaneTimelineOptions {
  readonly tracks: readonly SwimlaneTrack[];
  readonly locale?: string;
  /** Logical-day range used for the axis; defaults to `00:00–24:00`. */
  readonly rangeStartMinutes?: number;
  readonly rangeEndMinutes?: number;
  /** Current wall-clock minute (may extend past midnight with a late-night cutoff). */
  readonly nowMinutes?: number;
  readonly onSelectSession?: (sessionId: string) => void;
}

export interface RenderedSwimlaneTimeline {
  readonly element: HTMLElement;
  destroy(): void;
}

/** Formats an extended-day minute (which may exceed 1440) as a `HH:MM` wall clock. */
export function formatSwimlaneClock(minute: number): string {
  const safe = Number.isFinite(minute) ? Math.round(minute) : 0;
  const normalized = ((safe % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
}

/** Six-hourly crisp ticks covering the logical-day range (end-exclusive to avoid a duplicate 00:00). */
export function swimlaneTickMinutes(rangeStartMinutes: number, rangeEndMinutes: number): readonly number[] {
  const start = Math.min(rangeStartMinutes, rangeEndMinutes);
  const end = Math.max(rangeStartMinutes, rangeEndMinutes);
  const ticks: number[] = [];
  for (
    let minute = Math.ceil(start / SWIMLANE_TICK_STEP_MINUTES) * SWIMLANE_TICK_STEP_MINUTES;
    minute < end;
    minute += SWIMLANE_TICK_STEP_MINUTES
  ) {
    ticks.push(minute);
  }
  if (ticks.length === 0) ticks.push(start);
  return Object.freeze(ticks);
}

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  return node;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function segmentTooltip(segment: SwimlaneSegment): string {
  return `${formatSwimlaneClock(segment.startMinutes)}–${formatSwimlaneClock(segment.endMinutes)} · ${formatDurationCompact(segment.durationMinutes)}`;
}

/**
 * Pure zero-dependency horizontal multi-agent swimlane timeline (`Scene 11`).
 * Renders one lane per active agent (`Claude`, `Codex`, `WorkBuddy`, …) plus an optional
 * `人类 / Human` lane, proportional activity pills, six-hourly ticks, a now indicator and
 * hover/click affordances. No network, no `node:*`, no runtime dependencies.
 */
export function renderSwimlaneTimeline(
  doc: Document,
  options: SwimlaneTimelineOptions,
): RenderedSwimlaneTimeline {
  const locale = options.locale;
  const messages = agentDeckUiMessages(locale);
  const rangeStart = options.rangeStartMinutes ?? 0;
  const rangeEnd = options.rangeEndMinutes ?? 24 * 60;
  const span = Math.max(1, rangeEnd - rangeStart);
  const cleanups: Array<() => void> = [];

  const section = element(doc, "section", "spiral-day-deck__swimlane");
  section.dataset.rangeStart = String(Math.round(rangeStart));
  section.dataset.rangeEnd = String(Math.round(rangeEnd));

  const header = element(doc, "div", "spiral-day-deck__section-header");
  const title = element(doc, "strong", "spiral-day-deck__section-title");
  title.textContent = messages.t("agentDeck", "swimlane.title");
  header.append(title);
  section.append(header);

  if (options.tracks.length === 0) {
    const empty = element(doc, "p", "spiral-day-deck__swimlane-empty");
    empty.textContent = messages.t("agentDeck", "swimlane.empty");
    section.append(empty);
    return Object.freeze({ element: section, destroy() {} });
  }

  const axis = element(doc, "div", "spiral-day-deck__swimlane-axis");
  axis.setAttribute("aria-hidden", "true");
  const ticks = swimlaneTickMinutes(rangeStart, rangeEnd);
  for (const minute of ticks) {
    const tick = element(doc, "span", "spiral-day-deck__swimlane-tick");
    tick.dataset.minute = String(minute);
    tick.style.left = `${clampPercent(((minute - rangeStart) / span) * 100).toFixed(2)}%`;
    tick.textContent = formatSwimlaneClock(minute);
    axis.append(tick);
  }
  section.append(axis);

  for (const track of options.tracks) {
    const meta = track.kind === "human"
      ? { label: messages.t("agentDeck", "swimlane.human"), colorVar: "--sd-provider-human", fallbackColor: "#94a3b8" }
      : providerVisualMeta(track.provider ?? "claude");
    const lane = element(doc, "div", "spiral-day-deck__swimlane-lane");
    lane.dataset.trackKey = track.key;
    lane.dataset.kind = track.kind;

    const label = element(doc, "span", "spiral-day-deck__swimlane-label");
    const dot = element(doc, "span", "spiral-day-deck__provider-dot");
    dot.style.backgroundColor = `var(${meta.colorVar}, ${meta.fallbackColor})`;
    dot.setAttribute("aria-hidden", "true");
    const name = element(doc, "span", "spiral-day-deck__swimlane-name");
    name.textContent = meta.label;
    name.title = meta.label;
    label.append(dot, name);

    const trackEl = element(doc, "div", "spiral-day-deck__swimlane-track");
    trackEl.setAttribute("role", "group");
    trackEl.setAttribute("aria-label", meta.label);

    const tip = element(doc, "div", "spiral-day-deck__swimlane-tip");
    tip.hidden = true;

    for (const segment of track.segments) {
      const left = clampPercent(((segment.startMinutes - rangeStart) / span) * 100);
      const width = clampPercent((segment.durationMinutes / span) * 100);
      const pill = element(doc, "button", "spiral-day-deck__swimlane-seg");
      pill.type = "button";
      pill.dataset.startMinutes = String(Math.round(segment.startMinutes));
      pill.dataset.endMinutes = String(Math.round(segment.endMinutes));
      if (segment.sessionIds.length > 0) {
        pill.dataset.sessionId = segment.sessionIds[0]!;
      }
      pill.style.left = `${left.toFixed(2)}%`;
      pill.style.width = `${Math.max(0.6, width).toFixed(2)}%`;
      pill.style.backgroundColor = `var(${meta.colorVar}, ${meta.fallbackColor})`;
      const labelText = `${segment.title || meta.label} · ${segmentTooltip(segment)}`;
      pill.setAttribute("aria-label", labelText);
      pill.title = labelText;

      const showTip = (): void => {
        tip.textContent = labelText;
        tip.hidden = false;
        tip.dataset.side = left > 55 ? "start" : "end";
        tip.style.left = `${left.toFixed(2)}%`;
      };
      const hideTip = (): void => {
        tip.hidden = true;
      };
      const onClick = (): void => {
        const sessionId = segment.sessionIds[0];
        if (sessionId !== undefined) options.onSelectSession?.(sessionId);
      };
      pill.addEventListener("mouseenter", showTip);
      pill.addEventListener("mouseleave", hideTip);
      pill.addEventListener("focus", showTip);
      pill.addEventListener("blur", hideTip);
      pill.addEventListener("click", onClick);
      cleanups.push(() => {
        pill.removeEventListener("mouseenter", showTip);
        pill.removeEventListener("mouseleave", hideTip);
        pill.removeEventListener("focus", showTip);
        pill.removeEventListener("blur", hideTip);
        pill.removeEventListener("click", onClick);
      });
      trackEl.append(pill);
    }

    if (options.nowMinutes !== undefined && options.nowMinutes >= rangeStart && options.nowMinutes <= rangeEnd) {
      const now = element(doc, "span", "spiral-day-deck__swimlane-now");
      now.style.left = `${clampPercent(((options.nowMinutes - rangeStart) / span) * 100).toFixed(2)}%`;
      now.setAttribute("aria-hidden", "true");
      trackEl.append(now);
    }
    trackEl.append(tip);
    tip.hidden = true;

    const total = element(doc, "span", "spiral-day-deck__swimlane-total");
    total.textContent = formatDurationCompact(track.totalMinutes);
    if (track.totalTokens !== null) {
      total.title = `${formatMetricTokens(track.totalTokens)} tok`;
    }

    lane.append(label, trackEl, total);
    section.append(lane);
  }

  if (options.nowMinutes !== undefined && options.nowMinutes >= rangeStart && options.nowMinutes <= rangeEnd) {
    const nowLabel = element(doc, "span", "spiral-day-deck__swimlane-now-label");
    nowLabel.style.left = `${clampPercent(((options.nowMinutes - rangeStart) / span) * 100).toFixed(2)}%`;
    nowLabel.textContent = messages.t("agentDeck", "swimlane.now");
    axis.append(nowLabel);
  }

  return Object.freeze({
    element: section,
    destroy() {
      for (const fn of cleanups.splice(0)) fn();
      section.replaceChildren();
    },
  });
}
