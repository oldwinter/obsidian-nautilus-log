import type { PomodoroProjection } from "../../core/pomo-rail";
import { formatClockHHMM } from "../../core/task-state";
import type {
  AgentProviderId,
  CompletedPomodoroArc,
  PackedInnerTrackSpan,
} from "../../core/v2-types";
import {
  innerTrackRadialOffset,
  pomodoroEndDotPoint,
  pomodoroOuterRimOffset,
  spiralArcLinePath,
  type SpiralGeometry,
} from "./geometry";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

export interface ProviderVisualMeta {
  readonly label: string;
  readonly colorVar: string;
  readonly fallbackColor: string;
}

const PROVIDER_META: Readonly<Record<string, ProviderVisualMeta>> = Object.freeze({
  claude: Object.freeze({ label: "Claude", colorVar: "--spiral-day-agent-claude", fallbackColor: "#d97757" }),
  codex: Object.freeze({ label: "Codex", colorVar: "--spiral-day-agent-codex", fallbackColor: "#10a37f" }),
  antigravity: Object.freeze({ label: "Antigravity", colorVar: "--spiral-day-agent-antigravity", fallbackColor: "#4285f4" }),
  cursor: Object.freeze({ label: "Cursor", colorVar: "--spiral-day-agent-cursor", fallbackColor: "#7c3aed" }),
  "gemini-cli": Object.freeze({ label: "Gemini", colorVar: "--spiral-day-agent-gemini", fallbackColor: "#1a73e8" }),
  opencode: Object.freeze({ label: "OpenCode", colorVar: "--spiral-day-agent-opencode", fallbackColor: "#0ea5e9" }),
  hermes: Object.freeze({ label: "Hermes", colorVar: "--spiral-day-agent-hermes", fallbackColor: "#f59e0b" }),
  openclaw: Object.freeze({ label: "OpenClaw", colorVar: "--spiral-day-agent-default", fallbackColor: "#06b6d4" }),
  goose: Object.freeze({ label: "Goose", colorVar: "--spiral-day-agent-default", fallbackColor: "#6366f1" }),
  "grok-bot": Object.freeze({ label: "Grok Bot", colorVar: "--spiral-day-agent-default", fallbackColor: "#ec4899" }),
  "t3-code": Object.freeze({ label: "T3 Code", colorVar: "--spiral-day-agent-default", fallbackColor: "#14b8a6" }),
  "deepseek-harness": Object.freeze({ label: "DeepSeek", colorVar: "--spiral-day-agent-default", fallbackColor: "#3b82f6" }),
  "minimax-code": Object.freeze({ label: "MiniMax", colorVar: "--spiral-day-agent-default", fallbackColor: "#f97316" }),
  qwenwork: Object.freeze({ label: "QwenWork", colorVar: "--spiral-day-agent-default", fallbackColor: "#8b5cf6" }),
  qoder: Object.freeze({ label: "Qoder", colorVar: "--spiral-day-agent-default", fallbackColor: "#22c55e" }),
  workbuddy: Object.freeze({ label: "WorkBuddy", colorVar: "--spiral-day-agent-default", fallbackColor: "#eab308" }),
  "kimi-code": Object.freeze({ label: "Kimi Code", colorVar: "--spiral-day-agent-default", fallbackColor: "#0ea5e9" }),
  "doubao-work": Object.freeze({ label: "Doubao", colorVar: "--spiral-day-agent-default", fallbackColor: "#06b6d4" }),
  teleagent: Object.freeze({ label: "TeleAgent", colorVar: "--spiral-day-agent-default", fallbackColor: "#a855f7" }),
  cindy: Object.freeze({ label: "Cindy", colorVar: "--spiral-day-agent-default", fallbackColor: "#f43f5e" }),
  orca: Object.freeze({ label: "Orca", colorVar: "--spiral-day-agent-default", fallbackColor: "#64748b" }),
  trae: Object.freeze({ label: "Trae", colorVar: "--spiral-day-agent-default", fallbackColor: "#10b981" }),
});

export function providerVisualMeta(provider: AgentProviderId): ProviderVisualMeta {
  const known = PROVIDER_META[provider];
  if (known) return known;
  const label = provider.startsWith("acp:") ? provider.slice(4) : provider;
  return Object.freeze({
    label: label.charAt(0).toUpperCase() + label.slice(1),
    colorVar: "--spiral-day-agent-default",
    fallbackColor: "#8b5cf6",
  });
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
): SVGElementTagNameMap[K] {
  const node = doc.createElementNS(SVG_NAMESPACE, tag);
  if (className) node.setAttribute("class", className);
  return node;
}

export interface RenderPomodoroRailOptions {
  readonly projection: PomodoroProjection;
  readonly completedArcs: readonly CompletedPomodoroArc[];
  readonly playbackMinute?: number;
  readonly formatOverlapNote?: (titles: string) => string;
}

/**
 * Renders the outer-rim Pomodoro reservation rail on the spiral SVG:
 * - Subtle completed focus arcs
 * - Active solid red-orange elapsed arc
 * - Active dashed red-orange remaining reserved arc
 * - Hollow endpoint circle with tooltip (remaining time + overlapping fixed events)
 */
export function renderPomodoroRailLayer(
  doc: Document,
  geometry: SpiralGeometry,
  options: RenderPomodoroRailOptions,
): SVGGElement {
  const group = svgEl(doc, "g", "spiral-day-v2__pomo-layer");
  const offset = pomodoroOuterRimOffset(geometry);
  const clipMax = options.playbackMinute;

  for (const arc of options.completedArcs) {
    const end = clipMax !== undefined ? Math.min(arc.endMinutes, clipMax) : arc.endMinutes;
    if (end <= arc.startMinutes) continue;
    const d = spiralArcLinePath(arc.startMinutes, end, geometry, offset);
    if (!d) continue;
    const path = svgEl(doc, "path", "spiral-day-v2__pomo-completed-arc");
    path.setAttribute("d", d);
    path.dataset.pomoArcId = arc.id;
    const title = svgEl(doc, "title");
    const taskPart = arc.boundTaskTitle ? ` · ${arc.boundTaskTitle}` : "";
    title.textContent = `🍅 ${formatClockHHMM(arc.startMinutes)}–${formatClockHHMM(arc.endMinutes)} (${arc.durationMinutes}m)${taskPart}`;
    path.append(title);
    group.append(path);
  }

  const { projection } = options;
  if (!projection.active) return group;

  if (projection.elapsedArc) {
    const end = clipMax !== undefined
      ? Math.min(projection.elapsedArc.endMinutes, clipMax)
      : projection.elapsedArc.endMinutes;
    if (end > projection.elapsedArc.startMinutes) {
      const d = spiralArcLinePath(projection.elapsedArc.startMinutes, end, geometry, offset);
      if (d) {
        const elapsed = svgEl(doc, "path", "spiral-day-v2__pomo-elapsed-arc");
        elapsed.setAttribute("d", d);
        group.append(elapsed);
      }
    }
  }

  if (projection.reservedArc && clipMax === undefined) {
    const d = spiralArcLinePath(
      projection.reservedArc.startMinutes,
      projection.reservedArc.endMinutes,
      geometry,
      offset,
    );
    if (d) {
      const reserved = svgEl(doc, "path", "spiral-day-v2__pomo-reserved-arc");
      reserved.setAttribute("d", d);
      if (projection.overlappingFixedEvents.length > 0) {
        reserved.dataset.overlap = "true";
      }
      group.append(reserved);
    }
  }

  if (projection.endDotMinute !== undefined && clipMax === undefined) {
    const pt = pomodoroEndDotPoint(projection.endDotMinute, geometry, offset);
    const dot = svgEl(doc, "circle", "spiral-day-v2__pomo-end-dot");
    dot.setAttribute("cx", pt.x.toFixed(2));
    dot.setAttribute("cy", pt.y.toFixed(2));
    dot.setAttribute("r", "3.5");
    if (projection.overlappingFixedEvents.length > 0) {
      dot.dataset.overlap = "true";
    }
    const title = svgEl(doc, "title");
    const overlapTitles = projection.overlappingFixedEvents.map((e) => e.title).join(", ");
    const overlapNote = projection.overlappingFixedEvents.length > 0
      ? ` ${options.formatOverlapNote ? options.formatOverlapNote(overlapTitles) : `⚠ Overlaps fixed event: ${overlapTitles}`}`
      : "";
    title.textContent = `🍅 ${projection.countdownLabel} → ${formatClockHHMM(projection.endDotMinute)}${overlapNote}`;
    dot.append(title);
    group.append(dot);
  }

  return group;
}

export interface RenderInnerTracksOptions {
  readonly spans: readonly PackedInnerTrackSpan[];
  readonly playbackMinute?: number;
  readonly onHoverSpan?: (span: PackedInnerTrackSpan | null) => void;
  readonly onJumpToLine?: (path: string, lineNumber: number) => void;
  readonly onSelectSession?: (span: PackedInnerTrackSpan) => void;
}

export interface RenderedInnerTracksLayer {
  readonly group: SVGGElement;
  readonly cleanup: () => void;
}

/**
 * Renders concentric inner-ring multi-agent AI collaboration tracks inside the spiral.
 * Supports playback clipping, hover/focus detail callbacks, and double-click Daily Note jump.
 */
export function renderInnerAiTracksLayer(
  doc: Document,
  geometry: SpiralGeometry,
  options: RenderInnerTracksOptions,
): RenderedInnerTracksLayer {
  const group = svgEl(doc, "g", "spiral-day-v2__inner-tracks-layer");
  const cleanups: Array<() => void> = [];
  const clipMax = options.playbackMinute;

  for (const span of options.spans) {
    const end = clipMax !== undefined ? Math.min(span.endMinutes, clipMax) : span.endMinutes;
    if (end <= span.startMinutes) continue;
    const offset = innerTrackRadialOffset(span.lane, span.laneCount, geometry);
    const d = spiralArcLinePath(span.startMinutes, end, geometry, offset);
    if (!d) continue;

    const meta = providerVisualMeta(span.provider);
    const track = svgEl(doc, "path", "spiral-day-v2__inner-track");
    track.setAttribute("d", d);
    track.setAttribute("tabindex", "0");
    track.setAttribute("role", "button");
    track.dataset.provider = span.provider;
    track.dataset.status = span.status;
    track.dataset.lane = String(span.lane);
    track.dataset.spanId = span.id;
    track.style.stroke = `var(${meta.colorVar}, ${meta.fallbackColor})`;

    const durationMinutes = Math.max(1, Math.round(span.endMinutes - span.startMinutes));
    const aria = `${formatClockHHMM(span.startMinutes)}–${formatClockHHMM(span.endMinutes)} · ${durationMinutes}m · ${meta.label} · ${span.title}`;
    track.setAttribute("aria-label", aria);
    const title = svgEl(doc, "title");
    title.textContent = aria;
    track.append(title);

    const onEnter = (): void => {
      track.classList.add("is-hovered");
      options.onHoverSpan?.(span);
    };
    const onLeave = (): void => {
      track.classList.remove("is-hovered");
      options.onHoverSpan?.(null);
    };
    const onDblClick = (): void => {
      if (span.sourcePath !== undefined && span.lineNumber !== undefined) {
        options.onJumpToLine?.(span.sourcePath, span.lineNumber);
      } else {
        options.onSelectSession?.(span);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (span.sourcePath !== undefined && span.lineNumber !== undefined) {
          options.onJumpToLine?.(span.sourcePath, span.lineNumber);
        } else {
          options.onSelectSession?.(span);
        }
      }
    };

    track.addEventListener("mouseenter", onEnter);
    track.addEventListener("mouseleave", onLeave);
    track.addEventListener("focus", onEnter);
    track.addEventListener("blur", onLeave);
    track.addEventListener("dblclick", onDblClick);
    track.addEventListener("keydown", onKeyDown);
    cleanups.push(() => {
      track.removeEventListener("mouseenter", onEnter);
      track.removeEventListener("mouseleave", onLeave);
      track.removeEventListener("focus", onEnter);
      track.removeEventListener("blur", onLeave);
      track.removeEventListener("dblclick", onDblClick);
      track.removeEventListener("keydown", onKeyDown);
    });

    group.append(track);
  }

  return Object.freeze({
    group,
    cleanup: () => {
      for (const fn of cleanups.splice(0)) fn();
    },
  });
}
