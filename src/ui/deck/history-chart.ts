import type { AgentProviderId } from "../../core/v2-types";
import type { DailyProviderHistoryPoint } from "../../core/metrics";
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
    key:
      | "history.chartTitle"
      | "history.filterAll"
      | "history.filterRateLimited"
      | "history.filterRunning"
      | "history.filterWaiting",
  ): string;
}
function agentDeckUiMessages(locale: string | undefined): AgentDeckUiMessages {
  return createMessages({
    locale: locale ?? "zh-CN",
    namespaces: { agentDeck: agentDeckLocaleNamespace },
  }) as unknown as AgentDeckUiMessages;
}

export type DeckStatusFilter = "all" | "running" | "waiting" | "hitlimit";

export interface HistoryChartFilter {
  readonly provider: AgentProviderId | null;
  readonly status: DeckStatusFilter;
}

export const DEFAULT_HISTORY_FILTER: HistoryChartFilter = Object.freeze({
  provider: null,
  status: "all",
});

export interface HistoryChartOptions {
  readonly history: readonly DailyProviderHistoryPoint[];
  readonly locale?: string;
  /** Providers to expose as filter pills (defaults to every provider present in the window). */
  readonly activeProviders?: readonly AgentProviderId[];
  readonly filter?: HistoryChartFilter;
  readonly onFilterChange?: (filter: HistoryChartFilter) => void;
}

export interface RenderedHistoryChart {
  readonly element: HTMLElement;
  destroy(): void;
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

function dayAxisLabel(dateKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return dateKey;
  return `${match[2]}/${match[3]}`;
}

function dayTooltip(point: DailyProviderHistoryPoint): string {
  const tokens = point.totalTokens !== null ? ` · ${formatMetricTokens(point.totalTokens)} tok` : "";
  const breakdown = point.byProvider
    .filter((entry) => entry.activeMinutes > 0)
    .map((entry) => `${providerVisualMeta(entry.provider).label} ${formatDurationCompact(entry.activeMinutes)}`)
    .join(" · ");
  const head = `${point.dateKey} · ${formatDurationCompact(point.totalMinutes)}${tokens}`;
  return breakdown.length > 0 ? `${head} · ${breakdown}` : head;
}

function historyProviders(
  history: readonly DailyProviderHistoryPoint[],
): readonly AgentProviderId[] {
  const seen = new Set<AgentProviderId>();
  const ordered: AgentProviderId[] = [];
  for (const point of history) {
    for (const entry of point.byProvider) {
      if (seen.has(entry.provider)) continue;
      seen.add(entry.provider);
      ordered.push(entry.provider);
    }
  }
  return ordered;
}

/**
 * Pure zero-dependency 14-day stacked provider bar chart with clickable agent/status filter
 * pills (`Scene 11`). Every bar is a rounded stack of per-provider segments; hovering a day
 * shows its total duration, tokens and per-provider breakdown.
 */
export function renderHistoryChart(
  doc: Document,
  options: HistoryChartOptions,
): RenderedHistoryChart {
  const locale = options.locale;
  const messages = agentDeckUiMessages(locale);
  const filter = options.filter ?? DEFAULT_HISTORY_FILTER;
  const cleanups: Array<() => void> = [];
  const section = element(doc, "section", "spiral-day-deck__history-chart");

  const header = element(doc, "div", "spiral-day-deck__section-header");
  const title = element(doc, "strong", "spiral-day-deck__section-title");
  title.textContent = messages.t("agentDeck", "history.chartTitle");
  header.append(title);
  section.append(header);

  const windowProviders = historyProviders(options.history);
  const pillProviders = options.activeProviders && options.activeProviders.length > 0
    ? options.activeProviders.filter((provider) => windowProviders.includes(provider))
    : windowProviders;

  const legend = element(doc, "div", "spiral-day-deck__history-legend");
  for (const provider of windowProviders) {
    const meta = providerVisualMeta(provider);
    const item = element(doc, "span", "spiral-day-deck__history-legend-item");
    item.dataset.provider = provider;
    const dot = element(doc, "span", "spiral-day-deck__history-legend-dot");
    dot.style.backgroundColor = `var(${meta.colorVar}, ${meta.fallbackColor})`;
    dot.setAttribute("aria-hidden", "true");
    const label = element(doc, "span", "spiral-day-deck__history-legend-name");
    label.textContent = meta.label;
    item.append(dot, label);
    legend.append(item);
  }
  if (windowProviders.length > 0) section.append(legend);

  const maxMinutes = options.history.reduce(
    (max, point) => Math.max(max, point.totalMinutes),
    0,
  );
  const scale = Math.max(1, maxMinutes);

  const bars = element(doc, "div", "spiral-day-deck__history-bars");
  bars.setAttribute("role", "list");
  const tip = element(doc, "div", "spiral-day-deck__history-tip");
  tip.hidden = true;
  const columns = options.history.length;
  options.history.forEach((point, index) => {
    const column = element(doc, "div", "spiral-day-deck__history-col");
    column.dataset.dateKey = point.dateKey;
    column.dataset.totalMinutes = String(Math.round(point.totalMinutes));
    column.setAttribute("role", "listitem");
    column.setAttribute("aria-label", dayTooltip(point));

    const stack = element(doc, "div", "spiral-day-deck__history-stack");
    const heightRatio = Math.max(0.04, Math.min(1, point.totalMinutes / scale));
    stack.style.height = `calc((100% - 16px) * ${heightRatio.toFixed(4)})`;
    for (const entry of point.byProvider) {
      if (entry.activeMinutes <= 0) continue;
      const meta = providerVisualMeta(entry.provider);
      const segment = element(doc, "span", "spiral-day-deck__history-seg");
      segment.dataset.provider = entry.provider;
      segment.style.height = `${Math.max(2, Math.round((entry.activeMinutes / Math.max(1, point.totalMinutes)) * 100))}%`;
      segment.style.backgroundColor = `var(${meta.colorVar}, ${meta.fallbackColor})`;
      segment.title = `${meta.label} ${formatDurationCompact(entry.activeMinutes)}`;
      stack.append(segment);
    }
    if (point.totalMinutes <= 0) {
      stack.dataset.empty = "true";
    }

    const axis = element(doc, "span", "spiral-day-deck__history-day");
    axis.textContent = dayAxisLabel(point.dateKey);

    const showTip = (): void => {
      tip.textContent = dayTooltip(point);
      tip.hidden = false;
      tip.dataset.side = index > columns - 4 ? "start" : "end";
      tip.style.left = `${columns <= 1 ? 0 : Math.round((index / (columns - 1)) * 100)}%`;
    };
    const hideTip = (): void => {
      tip.hidden = true;
    };
    column.addEventListener("mouseenter", showTip);
    column.addEventListener("mouseleave", hideTip);
    column.addEventListener("focus", showTip);
    column.addEventListener("blur", hideTip);
    cleanups.push(() => {
      column.removeEventListener("mouseenter", showTip);
      column.removeEventListener("mouseleave", hideTip);
      column.removeEventListener("focus", showTip);
      column.removeEventListener("blur", hideTip);
    });

    column.append(stack, axis);
    bars.append(column);
  });
  bars.append(tip);
  section.append(bars);

  const pills = element(doc, "div", "spiral-day-deck__filter-pills");
  pills.setAttribute("role", "group");
  const emit = (next: HistoryChartFilter): void => {
    options.onFilterChange?.(Object.freeze(next));
  };
  const addPill = (
    text: string,
    active: boolean,
    kind: "all" | "provider" | "status",
    apply: () => HistoryChartFilter,
    dataset: Readonly<Record<string, string>> = {},
  ): void => {
    const pill = element(doc, "button", "spiral-day-deck__filter-pill");
    pill.type = "button";
    pill.dataset.filterKind = kind;
    for (const [key, value] of Object.entries(dataset)) pill.dataset[key] = value;
    pill.dataset.active = String(active);
    pill.setAttribute("aria-pressed", String(active));
    pill.textContent = text;
    const onClick = (): void => emit(apply());
    pill.addEventListener("click", onClick);
    cleanups.push(() => pill.removeEventListener("click", onClick));
    pills.append(pill);
  };

  addPill(messages.t("agentDeck", "history.filterAll"), filter.provider === null && filter.status === "all", "all", () =>
    DEFAULT_HISTORY_FILTER);
  for (const provider of pillProviders) {
    const meta = providerVisualMeta(provider);
    addPill(
      meta.label,
      filter.provider === provider,
      "provider",
      () => Object.freeze({
        provider: filter.provider === provider ? null : provider,
        status: filter.status,
      }),
      { provider },
    );
  }
  const statusPills: readonly [DeckStatusFilter, string][] = [
    ["running", messages.t("agentDeck", "history.filterRunning")],
    ["waiting", messages.t("agentDeck", "history.filterWaiting")],
    ["hitlimit", messages.t("agentDeck", "history.filterRateLimited")],
  ];
  for (const [status, label] of statusPills) {
    addPill(label, filter.status === status, "status", () => Object.freeze({
      provider: filter.provider,
      status: filter.status === status ? "all" : status,
    }), { status });
  }
  section.append(pills);

  return Object.freeze({
    element: section,
    destroy() {
      for (const fn of cleanups.splice(0)) fn();
      section.replaceChildren();
    },
  });
}
