import assert from "node:assert/strict";
import test from "node:test";

import type { LogicalDate } from "../../../src/core/day.ts";
import { createIdlePomodoroState, projectPomodoro } from "../../../src/core/pomo-rail.ts";
import { packInnerAgentTracks } from "../../../src/core/spiral-v2.ts";
import type { AgentProviderId, InnerTrackSpan } from "../../../src/core/v2-types.ts";
import { createMessages } from "../../../src/i18n/resolver.ts";
import {
  createProjectionRevision,
  missingSnapshot,
} from "../../../src/runtime/snapshots.ts";
import { validatePlannerTimeBounds } from "../../../src/ui/planner/geometry.ts";
import {
  PROVIDER_PALETTE,
  providerVisualMeta,
  renderInnerAiTracksLayer,
  renderInnerTrackLegend,
} from "../../../src/ui/planner/inner-tracks.ts";
import { renderV2HeaderStack } from "../../../src/ui/planner/pomo-bar.ts";
import { buildPlannerSpiralModel } from "../../../src/ui/planner/spiral.ts";
import {
  mountPlannerSurface,
  type PlannerRuntimePort,
  type PlannerV2Snapshot,
} from "../../../src/ui/planner/view.ts";
import { parseJournalDocument } from "../../../src/workspace/journal-parser.ts";
import { BOUNDS, plannerProjection } from "../planner/fixtures.ts";
import { FakeDocument, type FakeElement } from "./fake-dom.ts";

function span(
  id: string,
  provider: AgentProviderId,
  title: string,
  startMinutes: number,
  endMinutes: number,
  status: InnerTrackSpan["status"] = "DOING",
  tokens?: number,
): InnerTrackSpan {
  return Object.freeze({
    id,
    sessionId: `session-${id}`,
    provider,
    title,
    startMinutes,
    endMinutes,
    status,
    ...(tokens === undefined ? {} : { tokens }),
  });
}

function plannerGeometry() {
  const projection = plannerProjection("today");
  return buildPlannerSpiralModel(projection, BOUNDS, {
    mode: "wide",
    showCompleted: true,
    measureLabel: (label: string) => label.length * 8,
    labelMaxWidth: 220,
  }).geometry;
}

test("calibrated provider palette exposes semantic --sd-provider tokens for spiral, deck and chart", () => {
  assert.deepEqual(PROVIDER_PALETTE.claude, { light: "#ea6a3b", dark: "#f2835b" });
  assert.deepEqual(PROVIDER_PALETTE.codex, { light: "#3b82f6", dark: "#60a5fa" });
  assert.deepEqual(PROVIDER_PALETTE.workbuddy, { light: "#10b981", dark: "#34d399" });
  assert.deepEqual(PROVIDER_PALETTE["deepseek-harness"], { light: "#6366f1", dark: "#818cf6" });
  assert.deepEqual(PROVIDER_PALETTE.qoder, { light: "#8b5cf6", dark: "#a78bfa" });
  assert.deepEqual(PROVIDER_PALETTE.opencode, { light: "#06b6d4", dark: "#22d3ee" });

  for (const provider of ["claude", "codex", "workbuddy", "deepseek-harness", "qoder", "opencode"]) {
    const meta = providerVisualMeta(provider as AgentProviderId);
    assert.equal(meta.colorVar, `--sd-provider-${provider}`);
    assert.match(meta.fallbackColor, /^#[0-9a-f]{6}$/);
  }
});

test("inner arc tooltips bind provider, interval, duration, tokens and status; legend highlights providers", () => {
  const doc = new FakeDocument();
  const geometry = plannerGeometry();
  const packed = packInnerAgentTracks(
    [
      span("s1", "claude", "Build search", 9 * 60, 10 * 60, "DOING", 734_000),
      span("s2", "codex", "Verify schema", 11 * 60, 12 * 60, "TOREVIEW"),
    ],
    geometry.bounds,
  );

  const tooltips: string[] = [];
  const rendered = renderInnerAiTracksLayer(doc as unknown as Document, geometry, {
    spans: packed,
    locale: "zh-CN",
    bindTooltip: (_target, text) => tooltips.push(text),
    onHoverSpan: () => undefined,
  });
  assert.equal(tooltips.length, 2);
  assert.match(
    tooltips[0]!,
    /Claude · 09:00–10:00 \(60m\) · 734k tok · 进行中 · Build search/,
  );
  assert.match(tooltips[1]!, /Codex · 11:00–12:00 \(60m\) · 等你回复 · Verify schema/);
  // bindTooltip means no duplicate native <title> elements.
  const renderedGroup = rendered.group as unknown as FakeElement;
  assert.equal(renderedGroup.findAll((node) => node.tagName === "title").length, 0);

  rendered.setHighlightedProvider("claude");
  assert.equal(rendered.group.dataset.highlightProvider, "claude");
  rendered.setHighlightedProvider(null);
  assert.equal(rendered.group.dataset.highlightProvider, undefined);

  const highlights: Array<AgentProviderId | null> = [];
  const legend = renderInnerTrackLegend(doc as unknown as Document, {
    spans: packed,
    onHighlight: (provider) => highlights.push(provider),
  });
  assert.ok(legend);
  const legendEl = legend.element as unknown as FakeElement;
  const items = legendEl.findAll((node) => node.className === "spiral-day-v2__inner-legend-item");
  assert.deepEqual(items.map((item) => item.dataset.provider), ["claude", "codex"]);
  assert.deepEqual(
    legendEl.findAll((node) => node.className === "spiral-day-v2__inner-legend-name")
      .map((node) => node.textContent),
    ["Claude", "Codex"],
  );
  items[0]!.dispatch("mouseenter");
  items[1]!.dispatch("focus");
  items[0]!.dispatch("mouseleave");
  items[1]!.dispatch("blur");
  assert.deepEqual(highlights, ["claude", "codex", null, null]);
  legend.cleanup();

  rendered.cleanup();
});

test("collaboration strip stays visible for token-only sessions (dedupActiveMinutes === 0)", () => {
  const doc = new FakeDocument();
  const messages = createMessages({ locale: "en" });
  const pomodoro = projectPomodoro(createIdlePomodoroState(), Date.UTC(2026, 11, 1, 12, 0, 0), [], {
    startMinutes: 6 * 60,
    endMinutes: 23 * 60,
  });
  const withTokens = renderV2HeaderStack(doc as unknown as Document, {
    messages,
    mainlineTasks: [],
    mainlineExceedsRecommended: false,
    collaboration: {
      dedupActiveMinutes: 0,
      totalTokens: 5_000,
      maxConcurrency: 0,
      agents: [{ provider: "claude", activeMinutes: 0, tokens: 5_000, spanCount: 1 }],
    },
    pomodoro,
    defaultCustomMinutes: 25,
  });
  const withTokensEl = withTokens.element as unknown as FakeElement;
  const strip = withTokensEl.findAll((node) => node.className === "spiral-day-v2__collab-strip");
  assert.equal(strip.length, 1);
  assert.match(strip[0]!.findAll((node) => node.className === "spiral-day-v2__collab-summary")[0]!.textContent, /5k/);

  const empty = renderV2HeaderStack(doc as unknown as Document, {
    messages,
    mainlineTasks: [],
    mainlineExceedsRecommended: false,
    collaboration: { dedupActiveMinutes: 0, totalTokens: 0, maxConcurrency: 0, agents: [] },
    pomodoro,
    defaultCustomMinutes: 25,
  });
  const emptyEl = empty.element as unknown as FakeElement;
  assert.equal(emptyEl.findAll((node) => node.className === "spiral-day-v2__collab-strip").length, 0);
  withTokens.cleanup();
  empty.cleanup();
});

const DATE: LogicalDate = { year: 2026, month: 12, day: 1 };
const NOW_MS = new Date(2026, 11, 1, 14, 0, 0).getTime();

function v2Snapshot(): PlannerV2Snapshot {
  const journal = parseJournalDocument(
    "2026-12-01.md",
    [
      "# 2026-12-01",
      "- DOING Deep work 45m ^blk-deep",
      "- TODO Review 30m ^blk-review",
    ].join("\n"),
  );
  return {
    journal,
    innerTracks: [
      span("s1", "claude", "Build search", 9 * 60, 10 * 60, "DOING", 734_000),
      span("s2", "codex", "Verify schema", 11 * 60, 12 * 60, "TOREVIEW"),
    ],
    pomodoroState: createIdlePomodoroState(),
    nowEpochMs: NOW_MS,
    defaultDurationMinutes: 25,
    defaultCustomPomodoroMinutes: 25,
    journalModeEnabled: true,
    schedulePreset: "standard",
    dayCutoffHour: 0,
  };
}

function runtimePort(): PlannerRuntimePort {
  return {
    state: "ready",
    connect(ctx, listener) {
      const revision = createProjectionRevision({
        generation: 1,
        path: "2026-12-01.md",
        sourceFingerprint: "missing",
        settingsVersion: 1,
        logicalDate: ctx.logicalDate,
        minuteBucket: 1,
        timeZone: "UTC",
        grammarVersion: "v1",
      });
      listener(missingSnapshot(revision));
      return {
        setContext() {},
        setVisible() {},
        refresh() {},
        disconnect() {},
      };
    },
  };
}

test("V2 playback patches pomoLayer + innerLayer in place at 60fps without rebuilding the Planner DOM", () => {
  const snapshot = v2Snapshot();
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const bounds = validatePlannerTimeBounds({ startMinutes: 6 * 60, endMinutes: 23 * 60 });
  const navCalls: Array<-1 | 1 | "today"> = [];

  const frameCallbacks = new Map<number, () => void>();
  let frameSequence = 0;
  let fakeNow = 1_000;
  const globalObject = globalThis as unknown as {
    requestAnimationFrame?: (callback: () => void) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  const hadRaf = "requestAnimationFrame" in globalObject;
  const originalRaf = globalObject.requestAnimationFrame;
  const originalCancelRaf = globalObject.cancelAnimationFrame;
  const nowDescriptor = Object.getOwnPropertyDescriptor(performance, "now");
  globalObject.requestAnimationFrame = (callback: () => void): number => {
    frameSequence += 1;
    frameCallbacks.set(frameSequence, callback);
    return frameSequence;
  };
  globalObject.cancelAnimationFrame = (handle: number): void => {
    frameCallbacks.delete(handle);
  };
  Object.defineProperty(performance, "now", { configurable: true, value: () => fakeNow });

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtimePort(),
    { logicalDate: DATE, bounds, hostContext: "main" },
    {
      locale: "en",
      onNavigateDate: (target) => { navCalls.push(target); },
      v2: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
      },
    },
  );

  try {
    // Header `< Date > Today` navigator fires its optional callback only.
    const dateNav = root.findAll((node) => node.className === "spiral-day-planner__date-nav");
    assert.equal(dateNav.length, 1);
    assert.equal(
      dateNav[0]!.findAll((node) => node.className === "spiral-day-planner__date-value")[0]!.textContent,
      "2026-12-01",
    );
    root.findAll((node) => node.tagName === "button" && node.dataset.dateNav === "-1")[0]!.dispatch("click");
    root.findAll((node) => node.tagName === "button" && node.dataset.dateNav === "1")[0]!.dispatch("click");
    root.findAll((node) => node.tagName === "button" && node.dataset.dateNav === "today")[0]!.dispatch("click");
    assert.deepEqual(navCalls, [-1, 1, "today"]);

    // Legend rendered under the spiral for the two active providers.
    assert.equal(root.findAll((node) => node.className === "spiral-day-v2__inner-legend").length, 1);
    assert.equal(root.findAll((node) => node.className === "spiral-day-v2__inner-legend-item").length, 2);

    const svgBefore = root.findAll((node) => node.tagName === "svg")[0]!;
    const playButton = root.findAll((node) => node.dataset.control === "play")[0]!;
    assert.ok(playButton);

    playButton.dispatch("click");
    const svgAfterStart = root.findAll((node) => node.tagName === "svg")[0]!;
    const playButtonAfterStart = root.findAll((node) => node.dataset.control === "play")[0]!;
    const pomoAfterStart = root.findAll((node) =>
      node.className === "spiral-day-v2__pomo-layer")[0];
    const innerAfterStart = root.findAll((node) =>
      node.className === "spiral-day-v2__inner-tracks-layer")[0];
    assert.ok(frameCallbacks.size >= 1, "playback must schedule the next animation frame");

    // Advance the fake clock to ~23% of the 6s playback and run exactly one rAF tick.
    fakeNow = 2_400;
    const pending = [...frameCallbacks.values()].at(-1);
    frameCallbacks.clear();
    pending?.();

    const svgAfterTick = root.findAll((node) => node.tagName === "svg")[0]!;
    assert.equal(
      svgAfterTick,
      svgAfterStart,
      "the Planner SVG must never be rebuilt by playback ticks",
    );
    assert.notEqual(
      svgAfterStart,
      svgBefore,
      "starting playback legitimately performs exactly one full render",
    );
    assert.equal(
      root.findAll((node) => node.tagName === "svg").length,
      1,
      "incremental playback must not tear down the SVG",
    );
    assert.equal(
      root.findAll((node) => node.dataset.control === "play")[0],
      playButtonAfterStart,
      "a full #render() would recreate the header controls",
    );

    const pomoAfterTick = root.findAll((node) => node.className === "spiral-day-v2__pomo-layer")[0]!;
    assert.ok(pomoAfterTick, "the Pomodoro rail layer is still mounted");
    assert.notEqual(pomoAfterTick, pomoAfterStart, "the Pomodoro <g> layer is swapped in place");

    const innerArcCount = root.findAll((node) => node.className === "spiral-day-v2__inner-track").length;
    assert.equal(innerArcCount, 1, "the late 11:00–12:00 arc must be clipped out at ~09:58");
    const innerAfterTick = root.findAll((node) =>
      node.className === "spiral-day-v2__inner-tracks-layer")[0];
    assert.notEqual(innerAfterTick, innerAfterStart, "the inner track <g> layer is swapped in place");

    const clock = root.findAll((node) => node.className === "spiral-day-v2__playback-time")[0]!;
    assert.equal(clock.textContent, "09:58");
    const scrubber = root.findAll((node) => node.className === "spiral-day-v2__playback-scrubber")[0]!;
    assert.equal(scrubber.value, "233");
  } finally {
    surface.destroy();
    if (hadRaf && originalRaf) globalObject.requestAnimationFrame = originalRaf;
    else delete globalObject.requestAnimationFrame;
    if (originalCancelRaf) globalObject.cancelAnimationFrame = originalCancelRaf;
    else delete globalObject.cancelAnimationFrame;
    if (nowDescriptor) Object.defineProperty(performance, "now", nowDescriptor);
    else delete (performance as unknown as { now?: () => number }).now;
  }
});

test("Wave 7 QA-R2-P2-1: legend hover survives consecutive 60fps playback layer swaps", () => {
  const snapshot = v2Snapshot();
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const bounds = validatePlannerTimeBounds({ startMinutes: 6 * 60, endMinutes: 23 * 60 });

  const frameCallbacks = new Map<number, () => void>();
  let frameSequence = 0;
  let fakeNow = 1_000;
  const globalObject = globalThis as unknown as {
    requestAnimationFrame?: (callback: () => void) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  const hadRaf = "requestAnimationFrame" in globalObject;
  const originalRaf = globalObject.requestAnimationFrame;
  const originalCancelRaf = globalObject.cancelAnimationFrame;
  const nowDescriptor = Object.getOwnPropertyDescriptor(performance, "now");
  globalObject.requestAnimationFrame = (callback: () => void): number => {
    frameSequence += 1;
    frameCallbacks.set(frameSequence, callback);
    return frameSequence;
  };
  globalObject.cancelAnimationFrame = (handle: number): void => {
    frameCallbacks.delete(handle);
  };
  Object.defineProperty(performance, "now", { configurable: true, value: () => fakeNow });

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtimePort(),
    { logicalDate: DATE, bounds, hostContext: "main" },
    {
      locale: "en",
      v2: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
      },
    },
  );

  const tick = (): FakeElement => {
    const pending = [...frameCallbacks.values()].at(-1);
    frameCallbacks.clear();
    pending?.();
    return root.findAll((node) => node.className === "spiral-day-v2__inner-tracks-layer")[0]!;
  };

  try {
    root.findAll((node) => node.dataset.control === "play")[0]!.dispatch("click");
    const legendItem = root.findAll((node) =>
      node.className === "spiral-day-v2__inner-legend-item" && node.dataset.provider === "claude")[0]!;
    assert.ok(legendItem, "the Claude legend chip must exist");

    // Hover while playback is running: the current layer dims immediately.
    legendItem.dispatch("mouseenter");
    let layer = root.findAll((node) =>
      node.className === "spiral-day-v2__inner-tracks-layer")[0]!;
    assert.equal(layer.dataset.highlightProvider, "claude");

    // Every subsequent 16ms-style layer swap must re-apply the persisted hover.
    for (const offsetMs of [700, 1_400, 2_100]) {
      fakeNow = 1_000 + offsetMs;
      const next = tick();
      assert.notEqual(next, layer, "each playback tick swaps the inner <g> layer");
      assert.equal(
        next.dataset.highlightProvider,
        "claude",
        "the hovered provider must survive the layer swap without flicker",
      );
      layer = next;
    }

    // Leaving the chip clears the persisted highlight on the next swapped layer.
    legendItem.dispatch("mouseleave");
    fakeNow = 2_800;
    const cleared = tick();
    assert.equal(cleared.dataset.highlightProvider, undefined);
  } finally {
    surface.destroy();
    if (hadRaf && originalRaf) globalObject.requestAnimationFrame = originalRaf;
    else delete globalObject.requestAnimationFrame;
    if (originalCancelRaf) globalObject.cancelAnimationFrame = originalCancelRaf;
    else delete globalObject.cancelAnimationFrame;
    if (nowDescriptor) Object.defineProperty(performance, "now", nowDescriptor);
    else delete (performance as unknown as { now?: () => number }).now;
  }
});
