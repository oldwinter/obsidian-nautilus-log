import assert from "node:assert/strict";
import test from "node:test";

import type { DailyProviderHistoryPoint } from "../../../src/core/metrics.ts";
import {
  DEFAULT_HISTORY_FILTER,
  renderHistoryChart,
  type HistoryChartFilter,
} from "../../../src/ui/deck/history-chart.ts";
import { FakeDocument, type FakeElement } from "./fake-dom.ts";

function point(
  dateKey: string,
  minutes: number,
  tokens: number | null,
  byProvider: DailyProviderHistoryPoint["byProvider"],
): DailyProviderHistoryPoint {
  return Object.freeze({
    dateKey,
    dayStartEpochMs: Date.UTC(2026, 11, 1),
    totalMinutes: minutes,
    totalTokens: tokens,
    sessionCount: byProvider.reduce((sum, entry) => sum + entry.sessionCount, 0),
    byProvider: Object.freeze([...byProvider]),
  });
}

function history(): readonly DailyProviderHistoryPoint[] {
  return Array.from({ length: 14 }, (_, index) => {
    const day = 18 + index;
    const dateKey = `2026-12-${String(day).padStart(2, "0")}`;
    if (index === 13) {
      return point(dateKey, 90, 734_000, [
        { provider: "claude", activeMinutes: 60, totalTokens: 500_000, sessionCount: 1 },
        { provider: "codex", activeMinutes: 30, totalTokens: 234_000, sessionCount: 1 },
      ]);
    }
    return point(dateKey, 30, 96_000, [
      { provider: "claude", activeMinutes: 30, totalTokens: 96_000, sessionCount: 1 },
    ]);
  });
}

test("history chart renders 14 stacked provider bars with provider colors and MM/DD axis", () => {
  const doc = new FakeDocument();
  const rendered = renderHistoryChart(doc as unknown as Document, { history: history(), locale: "zh-CN" });
  const element = rendered.element as unknown as FakeElement;

  const columns = element.findAll((node) => node.className === "spiral-day-deck__history-col");
  assert.equal(columns.length, 14);
  assert.equal(columns[13]!.dataset.dateKey, "2026-12-31");
  assert.equal(columns[13]!.dataset.totalMinutes, "90");

  const lastSegments = columns[13]!.findAll((node) => node.className === "spiral-day-deck__history-seg");
  assert.deepEqual(lastSegments.map((node) => node.dataset.provider), ["claude", "codex"]);
  assert.equal(lastSegments[0]!.style.backgroundColor, "var(--sd-provider-claude, #ea6a3b)");
  assert.equal(lastSegments[1]!.style.backgroundColor, "var(--sd-provider-codex, #3b82f6)");
  assert.equal(lastSegments[0]!.style.height, "67%");
  assert.equal(lastSegments[1]!.style.height, "33%");

  const dayLabels = element.findAll((node) => node.className === "spiral-day-deck__history-day");
  assert.equal(dayLabels[0]!.textContent, "12/18");
  assert.equal(dayLabels[13]!.textContent, "12/31");

  const legend = element.findAll((node) => node.className === "spiral-day-deck__history-legend-item");
  assert.deepEqual(legend.map((node) => node.dataset.provider), ["claude", "codex"]);
});

test("history chart hover tooltip exposes totals, tokens and per-provider breakdown", () => {
  const doc = new FakeDocument();
  const rendered = renderHistoryChart(doc as unknown as Document, { history: history(), locale: "en" });
  const element = rendered.element as unknown as FakeElement;
  const lastColumn = element.findAll((node) => node.className === "spiral-day-deck__history-col")[13]!;
  const tip = element.findAll((node) => node.className === "spiral-day-deck__history-tip")[0]!;
  assert.equal(tip.hidden, true);
  lastColumn.dispatch("mouseenter");
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /2026-12-31 · 1h30m · 734k tok · Claude 1h · Codex 30m/);
  lastColumn.dispatch("mouseleave");
  assert.equal(tip.hidden, true);
});

test("history chart filter pills emit agent and status filters and reflect active state", () => {
  const doc = new FakeDocument();
  const events: HistoryChartFilter[] = [];
  const first = renderHistoryChart(doc as unknown as Document, {
    history: history(),
    locale: "zh-CN",
    onFilterChange: (filter) => events.push(filter),
  });
  const firstElement = first.element as unknown as FakeElement;

  const pills = firstElement.findAll((node) => node.className === "spiral-day-deck__filter-pill");
  assert.deepEqual(
    pills.map((pill) => pill.textContent),
    ["全部", "Claude", "Codex", "在跑", "待确认", "撞限额"],
  );
  assert.equal(pills[0]!.dataset.active, "true");

  pills[1]!.dispatch("click");
  assert.deepEqual(events.at(-1), { provider: "claude", status: "all" });
  pills[3]!.dispatch("click");
  assert.deepEqual(events.at(-1), { provider: null, status: "running" });
  pills[5]!.dispatch("click");
  assert.deepEqual(events.at(-1), { provider: null, status: "hitlimit" });
  pills[0]!.dispatch("click");
  assert.deepEqual(events.at(-1), DEFAULT_HISTORY_FILTER);

  const second = renderHistoryChart(doc as unknown as Document, {
    history: history(),
    locale: "zh-CN",
    filter: { provider: "codex", status: "waiting" },
  });
  const secondElement = second.element as unknown as FakeElement;
  const active = secondElement.findAll((node) => node.className === "spiral-day-deck__filter-pill")
    .filter((pill) => pill.dataset.active === "true");
  assert.deepEqual(active.map((pill) => pill.textContent), ["Codex", "待确认"]);
  assert.equal(active[0]!.getAttribute("aria-pressed"), "true");
});

test("history chart with an empty window keeps the frame but renders no bars", () => {
  const doc = new FakeDocument();
  const rendered = renderHistoryChart(doc as unknown as Document, { history: [], locale: "en" });
  const element = rendered.element as unknown as FakeElement;
  assert.equal(element.findAll((node) => node.className === "spiral-day-deck__history-col").length, 0);
  assert.equal(element.findAll((node) => node.className === "spiral-day-deck__history-legend").length, 0);
  assert.equal(element.findAll((node) => node.className === "spiral-day-deck__filter-pill").length, 4);
});
