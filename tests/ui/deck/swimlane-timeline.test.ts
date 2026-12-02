import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { SwimlaneSegment, SwimlaneTrack } from "../../../src/core/metrics.ts";
import type { AgentProviderId } from "../../../src/core/v2-types.ts";
import {
  formatSwimlaneClock,
  renderSwimlaneTimeline,
  swimlaneTickMinutes,
} from "../../../src/ui/deck/swimlane-timeline.ts";
import { FakeDocument, type FakeElement } from "./fake-dom.ts";

function segment(
  startMinutes: number,
  endMinutes: number,
  title: string,
  sessionId: string,
  rangeStart = 0,
  rangeEnd = 1440,
): SwimlaneSegment {
  const span = Math.max(1, rangeEnd - rangeStart);
  return Object.freeze({
    startMinutes,
    endMinutes,
    durationMinutes: Math.round(endMinutes - startMinutes),
    startRatio: (startMinutes - rangeStart) / span,
    widthRatio: (endMinutes - startMinutes) / span,
    title,
    sessionIds: Object.freeze([sessionId]),
  });
}

function track(
  key: string,
  kind: "agent" | "human",
  segments: readonly SwimlaneSegment[],
  totalMinutes: number,
  totalTokens: number | null = null,
): SwimlaneTrack {
  return Object.freeze({
    key: key as SwimlaneTrack["key"],
    kind,
    ...(kind === "agent" ? { provider: key as AgentProviderId } : {}),
    totalMinutes,
    sessionCount: segments.length,
    totalTokens,
    segments: Object.freeze([...segments]),
  });
}

test("swimlane clock + six-hourly ticks format crisp extended-day labels", () => {
  assert.equal(formatSwimlaneClock(0), "00:00");
  assert.equal(formatSwimlaneClock(9 * 60 + 5), "09:05");
  assert.equal(formatSwimlaneClock(25 * 60), "01:00");
  assert.equal(formatSwimlaneClock(-30), "23:30");
  assert.deepEqual([...swimlaneTickMinutes(0, 1440)], [0, 360, 720, 1080]);
  assert.deepEqual([...swimlaneTickMinutes(4 * 60, 28 * 60)], [360, 720, 1080, 1440]);
});

test("swimlane renders provider lanes, a human lane, proportional pills, now indicator and click-through", () => {
  const doc = new FakeDocument();
  const selected: string[] = [];
  const events: string[] = [];
  const rendered = renderSwimlaneTimeline(doc as unknown as Document, {
    tracks: [
      track("claude", "agent", [
        segment(9 * 60, 9 * 60 + 45, "Build search", "s-claude"),
      ], 45, 734_000),
      track("codex", "agent", [
        segment(11 * 60, 11 * 60 + 20, "Verify schema", "s-codex"),
      ], 20, null),
      track("human", "human", [segment(8 * 60, 8 * 60 + 30, "晨读", "")], 30),
    ],
    locale: "zh-CN",
    nowMinutes: 10 * 60,
    onSelectSession: (sessionId) => {
      events.push("select");
      selected.push(sessionId);
    },
  });
  const element = rendered.element as unknown as FakeElement;

  assert.equal(rendered.element.className, "spiral-day-deck__swimlane");
  const lanes = element.findAll((node) => node.className === "spiral-day-deck__swimlane-lane");
  assert.equal(lanes.length, 3);
  assert.deepEqual(lanes.map((lane) => lane.dataset.trackKey), ["claude", "codex", "human"]);
  assert.equal(lanes[2]!.dataset.kind, "human");

  const claudeSeg = element.findAll((node) => node.className === "spiral-day-deck__swimlane-seg")[0]!;
  assert.equal(claudeSeg.dataset.sessionId, "s-claude");
  assert.equal(claudeSeg.style.left, "37.50%");
  assert.equal(claudeSeg.style.width, "3.13%");
  assert.match(claudeSeg.getAttribute("aria-label") ?? "", /Build search · 09:00–09:45 · 45m/);

  const tip = element.findAll((node) => node.className === "spiral-day-deck__swimlane-tip")[0]!;
  assert.equal(tip.hidden, true);
  claudeSeg.dispatch("mouseenter");
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /Build search/);
  claudeSeg.dispatch("mouseleave");
  assert.equal(tip.hidden, true);

  claudeSeg.dispatch("click");
  assert.deepEqual(selected, ["s-claude"]);
  assert.deepEqual(events, ["select"]);

  const nowMarkers = element.findAll((node) => node.className === "spiral-day-deck__swimlane-now");
  assert.equal(nowMarkers.length, 3);
  assert.equal(nowMarkers[0]!.style.left, "41.67%");
  const nowLabel = element.findAll((node) => node.className === "spiral-day-deck__swimlane-now-label")[0]!;
  assert.equal(nowLabel.textContent, "现在");

  const totals = element.findAll((node) => node.className === "spiral-day-deck__swimlane-total");
  assert.deepEqual(totals.map((node) => node.textContent), ["45m", "20m", "30m"]);

  rendered.destroy();
  assert.equal(rendered.element.children.length, 0);
});

test("swimlane shows a graceful compact empty state when no spans exist yet today", () => {
  const doc = new FakeDocument();
  const rendered = renderSwimlaneTimeline(doc as unknown as Document, { tracks: [], locale: "en" });
  const element = rendered.element as unknown as FakeElement;
  assert.equal(
    element.findAll((node) => node.className === "spiral-day-deck__swimlane-empty")[0]!.textContent,
    "No agent activity yet today.",
  );
  assert.equal(element.findAll((node) => node.className === "spiral-day-deck__swimlane-lane").length, 0);
});

test("Wave 7 R2-P2-2: the swimlane axis margins match the lane grid at both breakpoints", () => {
  const css = readFileSync("styles/agent-deck.css", "utf8");
  const axisBlocks = [...css.matchAll(/\.spiral-day-deck__swimlane-axis\s*\{([^}]*)\}/g)]
    .map((match) => match[1]!);
  assert.equal(axisBlocks.length, 2, "default and <=300px axis rules must both exist");

  const laneBlocks = [...css.matchAll(/\.spiral-day-deck__swimlane-lane\s*\{([^}]*)\}/g)]
    .map((match) => match[1]!);

  const margins = (block: string): { start: number; end: number } => {
    const start = /margin-inline-start:\s*(\d+)px/.exec(block)?.[1];
    const end = /margin-inline-end:\s*(\d+)px/.exec(block)?.[1];
    assert.ok(start !== undefined && end !== undefined, `missing axis margins in ${block}`);
    return { start: Number(start), end: Number(end) };
  };
  const columns = (block: string): { label: number; duration: number } => {
    const match = /grid-template-columns:\s*(\d+)px minmax\(0, 1fr\) (\d+)px/.exec(block);
    assert.ok(match, `missing lane grid in ${block}`);
    return { label: Number(match[1]), duration: Number(match[2]) };
  };
  const gap = Number(/gap:\s*(\d+)px/.exec(laneBlocks[0]!)?.[1]);
  assert.equal(gap, 4, "the base lane grid gap drives both axis margins");

  const wideGrid = columns(laneBlocks[0]!);
  const wideAxis = margins(axisBlocks[0]!);
  assert.equal(wideGrid.label, 86);
  assert.equal(wideGrid.duration, 42);
  assert.equal(wideAxis.start, wideGrid.label + gap);
  assert.equal(wideAxis.end, wideGrid.duration + gap);

  const narrowGrid = columns(laneBlocks[1]!);
  const narrowAxis = margins(axisBlocks[1]!);
  assert.equal(narrowGrid.label, 72);
  assert.equal(narrowGrid.duration, 34);
  assert.equal(narrowAxis.start, narrowGrid.label + gap);
  assert.equal(narrowAxis.end, narrowGrid.duration + gap);
});
