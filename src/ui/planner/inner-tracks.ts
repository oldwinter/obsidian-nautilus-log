import type { PomodoroProjection } from "../../core/pomo-rail";
import { formatCompactTokens } from "../../core/spiral-v2";
import { formatClockHHMM } from "../../core/task-state";
import type {
  AgentProviderId,
  CompletedPomodoroArc,
  PackedInnerTrackSpan,
  V2TaskStatus,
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

/**
 * Calibrated provider palette shared by the Spiral inner rings, swimlane, 14-day chart and
 * Agent Deck cards. `light` / `dark` values back the semantic `--sd-provider-*` CSS tokens.
 */
export const PROVIDER_PALETTE: Readonly<
  Record<string, Readonly<{ readonly light: string; readonly dark: string }>>
> = Object.freeze({
  claude: Object.freeze({ light: "#ea6a3b", dark: "#f2835b" }),
  codex: Object.freeze({ light: "#3b82f6", dark: "#60a5fa" }),
  workbuddy: Object.freeze({ light: "#10b981", dark: "#34d399" }),
  "deepseek-harness": Object.freeze({ light: "#6366f1", dark: "#818cf6" }),
  qoder: Object.freeze({ light: "#8b5cf6", dark: "#a78bfa" }),
  opencode: Object.freeze({ light: "#06b6d4", dark: "#22d3ee" }),
});

const PROVIDER_META: Readonly<Record<string, ProviderVisualMeta>> = Object.freeze({
  claude: Object.freeze({ label: "Claude", colorVar: "--sd-provider-claude", fallbackColor: "#ea6a3b" }),
  codex: Object.freeze({ label: "Codex", colorVar: "--sd-provider-codex", fallbackColor: "#3b82f6" }),
  antigravity: Object.freeze({ label: "Antigravity", colorVar: "--spiral-day-agent-antigravity", fallbackColor: "#4285f4" }),
  cursor: Object.freeze({ label: "Cursor", colorVar: "--spiral-day-agent-cursor", fallbackColor: "#7c3aed" }),
  "gemini-cli": Object.freeze({ label: "Gemini", colorVar: "--spiral-day-agent-gemini", fallbackColor: "#1a73e8" }),
  opencode: Object.freeze({ label: "OpenCode", colorVar: "--sd-provider-opencode", fallbackColor: "#06b6d4" }),
  hermes: Object.freeze({ label: "Hermes", colorVar: "--spiral-day-agent-hermes", fallbackColor: "#f59e0b" }),
  openclaw: Object.freeze({ label: "OpenClaw", colorVar: "--spiral-day-agent-default", fallbackColor: "#06b6d4" }),
  goose: Object.freeze({ label: "Goose", colorVar: "--spiral-day-agent-default", fallbackColor: "#6366f1" }),
  "grok-bot": Object.freeze({ label: "Grok Bot", colorVar: "--spiral-day-agent-default", fallbackColor: "#ec4899" }),
  "t3-code": Object.freeze({ label: "T3 Code", colorVar: "--spiral-day-agent-default", fallbackColor: "#14b8a6" }),
  "deepseek-harness": Object.freeze({ label: "DeepSeek", colorVar: "--sd-provider-deepseek-harness", fallbackColor: "#6366f1" }),
  "minimax-code": Object.freeze({ label: "MiniMax", colorVar: "--spiral-day-agent-default", fallbackColor: "#f97316" }),
  qwenwork: Object.freeze({ label: "QwenWork", colorVar: "--spiral-day-agent-default", fallbackColor: "#8b5cf6" }),
  qoder: Object.freeze({ label: "Qoder", colorVar: "--sd-provider-qoder", fallbackColor: "#8b5cf6" }),
  workbuddy: Object.freeze({ label: "WorkBuddy", colorVar: "--sd-provider-workbuddy", fallbackColor: "#10b981" }),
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
  readonly locale?: string;
  /**
   * Binds a rich floating planner tooltip to an arc. When omitted, a native `<title>` fallback
   * is rendered instead (used by the per-frame incremental playback path for 60fps swaps).
   */
  readonly bindTooltip?: (target: SVGElement, text: string) => void;
  readonly onHoverSpan?: (span: PackedInnerTrackSpan | null) => void;
  readonly onJumpToLine?: (path: string, lineNumber: number) => void;
  readonly onSelectSession?: (span: PackedInnerTrackSpan) => void;
}

export interface RenderedInnerTracksLayer {
  readonly group: SVGGElement;
  readonly cleanup: () => void;
  /** Dims every other provider's arcs while a legend chip is hovered. */
  readonly setHighlightedProvider: (provider: AgentProviderId | null) => void;
}

export interface RenderInnerTrackLegendOptions {
  readonly spans: readonly PackedInnerTrackSpan[];
  readonly locale?: string;
  readonly onHighlight?: (provider: AgentProviderId | null) => void;
}

export interface RenderedInnerTrackLegend {
  readonly element: HTMLElement;
  readonly cleanup: () => void;
}

function isZhLocale(locale: string | undefined): boolean {
  return (locale ?? "zh-CN").toLowerCase().startsWith("zh");
}

function statusLabel(status: V2TaskStatus, locale: string | undefined): string {
  const zh = isZhLocale(locale);
  switch (status) {
    case "DOING":
      return zh ? "进行中" : "running";
    case "DELEGATED":
      return zh ? "已委派" : "delegated";
    case "NEEDOK?":
      return zh ? "等你点允许" : "needs approval";
    case "HITLIMIT":
      return zh ? "撞限额" : "rate limited";
    case "TOREVIEW":
      return zh ? "等你回复" : "needs review";
    case "DONE":
      return zh ? "已完成" : "done";
    case "PAUSED":
      return zh ? "已暂停" : "paused";
    case "WAITING":
      return zh ? "等待中" : "waiting";
    case "SUSPENDED":
      return zh ? "已挂起" : "suspended";
    case "CANCELLED":
      return zh ? "已取消" : "cancelled";
    default:
      return zh ? "待办" : "todo";
  }
}

function innerTrackTooltip(span: PackedInnerTrackSpan, locale: string | undefined): string {
  const meta = providerVisualMeta(span.provider);
  const durationMinutes = Math.max(1, Math.round(span.endMinutes - span.startMinutes));
  const tokenPart = span.tokens !== undefined && Number.isFinite(span.tokens)
    ? ` · ${formatCompactTokens(span.tokens)} tok`
    : "";
  return `${meta.label} · ${formatClockHHMM(span.startMinutes)}–${formatClockHHMM(span.endMinutes)} (${durationMinutes}m)${tokenPart} · ${statusLabel(span.status, locale)} · ${span.title}`;
}

/**
 * Compact bottom legend under the spiral (`f_021`): one colored dash per provider active on the
 * displayed day. Hovering or focusing a chip dims every other provider's arcs via opacity.
 */
export function renderInnerTrackLegend(
  doc: Document,
  options: RenderInnerTrackLegendOptions,
): RenderedInnerTrackLegend | undefined {
  const providers: AgentProviderId[] = [];
  for (const span of options.spans) {
    if (!providers.includes(span.provider)) providers.push(span.provider);
  }
  if (providers.length === 0) return undefined;

  const legend = doc.createElement("div");
  legend.className = "spiral-day-v2__inner-legend";
  legend.setAttribute("role", "list");
  const cleanups: Array<() => void> = [];

  for (const provider of providers) {
    const meta = providerVisualMeta(provider);
    const item = doc.createElement("span");
    item.className = "spiral-day-v2__inner-legend-item";
    item.dataset.provider = provider;
    item.setAttribute("role", "listitem");
    item.tabIndex = 0;
    const dash = doc.createElement("span");
    dash.className = "spiral-day-v2__inner-legend-dash";
    dash.style.backgroundColor = `var(${meta.colorVar}, ${meta.fallbackColor})`;
    dash.setAttribute("aria-hidden", "true");
    const name = doc.createElement("span");
    name.className = "spiral-day-v2__inner-legend-name";
    name.textContent = meta.label;
    item.append(dash, name);

    const highlight = (): void => options.onHighlight?.(provider);
    const clear = (): void => options.onHighlight?.(null);
    item.addEventListener("mouseenter", highlight);
    item.addEventListener("mouseleave", clear);
    item.addEventListener("focus", highlight);
    item.addEventListener("blur", clear);
    cleanups.push(() => {
      item.removeEventListener("mouseenter", highlight);
      item.removeEventListener("mouseleave", clear);
      item.removeEventListener("focus", highlight);
      item.removeEventListener("blur", clear);
    });
    legend.append(item);
  }

  return Object.freeze({
    element: legend,
    cleanup: () => {
      for (const fn of cleanups.splice(0)) fn();
      legend.replaceChildren();
    },
  });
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
    if (options.bindTooltip) {
      options.bindTooltip(track, innerTrackTooltip(span, options.locale));
    } else {
      const title = svgEl(doc, "title");
      title.textContent = innerTrackTooltip(span, options.locale);
      track.append(title);
    }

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
    setHighlightedProvider: (provider: AgentProviderId | null) => {
      if (provider === null) {
        delete group.dataset.highlightProvider;
      } else {
        group.dataset.highlightProvider = provider;
      }
    },
  });
}
