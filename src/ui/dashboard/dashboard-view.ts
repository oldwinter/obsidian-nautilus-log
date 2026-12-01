import type { AgentDeckRuntime } from "../../agent-deck/runtime/agent-deck-runtime";
import {
  buildCollaborationDashboard,
  formatCollaborationBrief,
  type CollaborationDashboardReport,
  type DashboardRangePreset,
  type ProjectSortField,
  type SortDirection,
} from "../../core/dashboard-metrics";
import { formatMetricTokens } from "../../core/metrics";
import { formatDurationCompact } from "../../core/pomo-rail";
import { resolveDayCutoffConfig } from "../../core/spiral-v2";
import type { AgentProviderId, V2Settings } from "../../core/v2-types";
import { createMessages } from "../../i18n/resolver";
import { insightsNamespace, type InsightsMessages } from "../dreaming/memory-review-modal";
import { providerVisualMeta } from "../planner/inner-tracks";

export interface DashboardSurfaceOptions {
  readonly runtime: AgentDeckRuntime;
  readonly getSettings: () => V2Settings;
  readonly locale?: string;
  readonly now?: () => number;
  readonly onOpenDeck?: () => void | Promise<void>;
  readonly onCopyBrief?: (briefMarkdown: string, report: CollaborationDashboardReport) => void | Promise<void>;
  readonly onSelectHeatmapDate?: (dateKey: string) => void | Promise<void>;
  readonly onOpenProjectPage?: (projectName: string, workspacePath?: string) => void | Promise<void>;
  readonly onJumpToSession?: (notePath: string, blockId?: string) => void | Promise<void>;
  readonly onOverrideProjectAttribution?: (
    sessionOrWorkspaceKey: string,
    newProjectName: string,
  ) => void | Promise<void>;
}

export interface DashboardSurface {
  setLocale(locale: string): void;
  rerender(): void;
  destroy(): void;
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

/**
 * Pure DOM surface for the AI Collaboration Review Dashboard (`M15`):
 * - Range pills (`7天 / 30天 / 90天 / 最近一年` + custom date inputs)
 * - Actions: `[会话面板]`, `[刷新数据]`, `[复制简报]`
 * - Clickable Daily Token Heatmap, 4 Headline KPI cards, 24h Rhythm & Concurrency chart
 * - Cross-filtering Agent Distribution & Model Distribution
 * - Sortable & expandable Project Effort table with `[打开页面]` and manual project re-attribution
 */
export function mountDashboardSurface(
  root: HTMLElement,
  options: DashboardSurfaceOptions,
): DashboardSurface {
  const doc = root.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { insights: insightsNamespace },
  }) as unknown as InsightsMessages;

  let preset: DashboardRangePreset = "30d";
  let customStartDate = "";
  let customEndDate = "";
  let filterProvider: AgentProviderId | undefined;
  let filterModel: string | undefined;
  let sortField: ProjectSortField = "duration";
  let sortDirection: SortDirection = "desc";
  let projectSearch = "";
  let showAllProjects = false;
  const expandedProjects = new Set<string>();
  let destroyed = false;

  const cleanups: Array<() => void> = [];
  const clearCleanups = (): void => {
    for (const fn of cleanups.splice(0)) fn();
  };

  const bind = (target: HTMLElement, type: string, fn: (event: Event) => void): void => {
    target.addEventListener(type, fn);
    cleanups.push(() => target.removeEventListener(type, fn));
  };

  root.classList.add("spiral-day-dashboard");

  const render = (): void => {
    if (destroyed) return;
    clearCleanups();
    root.replaceChildren();

    const settings = options.getSettings();
    const cutoffConfig = resolveDayCutoffConfig(settings.schedulePreset, {
      startHour: 8,
      endHour: 23,
      cutoffHour: settings.dayCutoffHour,
    });
    const sessions = options.runtime.snapshot.allSessions;
    const report = buildCollaborationDashboard(sessions, {
      preset,
      ...(options.now ? { nowEpochMs: options.now() } : {}),
      ...(customStartDate ? { customStartDate } : {}),
      ...(customEndDate ? { customEndDate } : {}),
      ...(filterProvider ? { filterProvider } : {}),
      ...(filterModel ? { filterModel } : {}),
      ...(settings.projectAttributionOverrides
        ? { projectAttributionOverrides: settings.projectAttributionOverrides }
        : {}),
      dayCutoffHour: cutoffConfig.cutoffHour,
      locale: messages.locale,
      projectSortField: sortField,
      projectSortDirection: sortDirection,
    });

    // 1. Top Header Bar (Title + Range Pills + Custom Date Inputs + Action Buttons)
    const topBar = el(doc, "header", "spiral-day-dashboard__header");
    const title = el(doc, "h2", "spiral-day-dashboard__title");
    title.textContent = messages.t("insights", "dashboard.title");
    topBar.append(title);

    const rangeRow = el(doc, "div", "spiral-day-dashboard__ranges");
    const presets: readonly [
      DashboardRangePreset,
      | "dashboard.rangeToday"
      | "dashboard.range7d"
      | "dashboard.range30d"
      | "dashboard.range90d"
      | "dashboard.range365d",
    ][] = [
      ["today", "dashboard.rangeToday"],
      ["7d", "dashboard.range7d"],
      ["30d", "dashboard.range30d"],
      ["90d", "dashboard.range90d"],
      ["365d", "dashboard.range365d"],
    ];
    for (const [id, key] of presets) {
      const btn = el(doc, "button", "spiral-day-dashboard__pill");
      btn.type = "button";
      btn.dataset.rangePreset = id;
      btn.dataset.active = String(preset === id);
      btn.textContent = messages.t("insights", key);
      bind(btn, "click", () => {
        preset = id;
        customStartDate = "";
        customEndDate = "";
        render();
      });
      rangeRow.append(btn);
    }

    const startIn = el(doc, "input", "spiral-day-dashboard__date-input");
    startIn.type = "date";
    startIn.dataset.dateBound = "start";
    startIn.value = customStartDate || report.startDateKey;
    bind(startIn, "change", () => {
      customStartDate = startIn.value;
      preset = "custom";
      render();
    });
    const endIn = el(doc, "input", "spiral-day-dashboard__date-input");
    endIn.type = "date";
    endIn.dataset.dateBound = "end";
    endIn.value = customEndDate || report.endDateKey;
    bind(endIn, "change", () => {
      customEndDate = endIn.value;
      preset = "custom";
      render();
    });
    rangeRow.append(startIn, endIn);
    topBar.append(rangeRow);

    const actionRow = el(doc, "div", "spiral-day-dashboard__actions");
    if (options.onOpenDeck) {
      const deckBtn = el(doc, "button", "spiral-day-dashboard__btn");
      deckBtn.type = "button";
      deckBtn.dataset.dashboardAction = "open-deck";
      deckBtn.textContent = messages.t("insights", "dashboard.openDeck");
      bind(deckBtn, "click", () => void options.onOpenDeck?.());
      actionRow.append(deckBtn);
    }
    const refreshBtn = el(doc, "button", "spiral-day-dashboard__btn");
    refreshBtn.type = "button";
    refreshBtn.dataset.dashboardAction = "refresh";
    refreshBtn.textContent = messages.t("insights", "dashboard.refresh");
    bind(refreshBtn, "click", () => void options.runtime.scanNow());
    actionRow.append(refreshBtn);

    const briefBtn = el(doc, "button", "spiral-day-dashboard__btn spiral-day-dashboard__btn--primary mod-cta");
    briefBtn.type = "button";
    briefBtn.dataset.dashboardAction = "copy-brief";
    briefBtn.textContent = messages.t("insights", "dashboard.copyBrief");
    bind(briefBtn, "click", () => {
      const brief = formatCollaborationBrief(report, messages.locale);
      void options.onCopyBrief?.(brief, report);
    });
    actionRow.append(briefBtn);

    if (filterProvider || filterModel) {
      const clearBtn = el(doc, "button", "spiral-day-dashboard__btn");
      clearBtn.type = "button";
      clearBtn.dataset.dashboardAction = "clear-filter";
      clearBtn.textContent = messages.t("insights", "dashboard.clearFilter");
      bind(clearBtn, "click", () => {
        filterProvider = undefined;
        filterModel = undefined;
        render();
      });
      actionRow.append(clearBtn);
    }

    topBar.append(actionRow);
    root.append(topBar);

    // 2. Four Headline KPI Cards
    const kpis = el(doc, "section", "spiral-day-dashboard__kpis");
    const addKpi = (id: string, label: string, value: string): void => {
      const card = el(doc, "div", "spiral-day-dashboard__kpi-card");
      card.dataset.kpi = id;
      const lbl = el(doc, "span", "spiral-day-dashboard__kpi-label");
      lbl.textContent = label;
      const val = el(doc, "strong", "spiral-day-dashboard__kpi-value");
      val.textContent = value;
      card.append(lbl, val);
      kpis.append(card);
    };
    addKpi(
      "tokens",
      messages.t("insights", "dashboard.kpiTokens"),
      report.tokenDataAvailable
        ? formatMetricTokens(report.totalTokens)
        : messages.t("insights", "dashboard.tokensUnavailable"),
    );
    addKpi(
      "duration",
      messages.t("insights", "dashboard.kpiDuration"),
      formatDurationCompact(report.dedupedActiveMinutes),
    );
    addKpi("sessions", messages.t("insights", "dashboard.kpiSessions"), String(report.sessionCount));
    addKpi("activeDays", messages.t("insights", "dashboard.kpiActiveDays"), String(report.activeDays));
    root.append(kpis);

    // 3. Clickable Daily Token Heatmap
    const heatSec = el(doc, "section", "spiral-day-dashboard__section");
    const heatTitle = el(doc, "h3", "spiral-day-dashboard__section-title");
    heatTitle.textContent = messages.t("insights", "dashboard.heatmapTitle");
    const heatGrid = el(doc, "div", "spiral-day-dashboard__heatmap");
    for (const cell of report.heatmap) {
      const sq = el(doc, "button", "spiral-day-dashboard__heat-cell");
      sq.type = "button";
      sq.dataset.dateKey = cell.dateKey;
      sq.dataset.level = String(cell.intensityLevel);
      sq.title = `${cell.dateKey} · ${formatDurationCompact(cell.activeMinutes)} · ${cell.tokenDataAvailable ? formatMetricTokens(cell.totalTokens) : messages.t("insights", "dashboard.tokensUnavailable")}`;
      bind(sq, "click", () => void options.onSelectHeatmapDate?.(cell.dateKey));
      heatGrid.append(sq);
    }
    heatSec.append(heatTitle, heatGrid);
    root.append(heatSec);

    // 4. 24-Hour Stacked Rhythm & Concurrency Chart
    const rhythmSec = el(doc, "section", "spiral-day-dashboard__section");
    const rhythmHead = el(doc, "div", "spiral-day-dashboard__section-head");
    const rhythmTitle = el(doc, "h3", "spiral-day-dashboard__section-title");
    rhythmTitle.textContent = messages.t("insights", "dashboard.rhythmTitle");
    const rhythmMetaWrap = el(doc, "div", "spiral-day-dashboard__rhythm-meta-wrap");
    const rhythmLegend = el(doc, "span", "spiral-day-dashboard__rhythm-legend");
    const activeSwatch = el(doc, "span", "spiral-day-dashboard__legend-item");
    const activeDot = el(doc, "span", "spiral-day-dashboard__legend-swatch spiral-day-dashboard__legend-swatch--active");
    activeDot.setAttribute?.("aria-hidden", "true");
    activeSwatch.append(activeDot, doc.createTextNode ? doc.createTextNode(messages.t("insights", "dashboard.legendActive")) : (() => { const s = el(doc, "span"); s.textContent = messages.t("insights", "dashboard.legendActive"); return s; })());
    const parallelSwatch = el(doc, "span", "spiral-day-dashboard__legend-item");
    const parallelDot = el(doc, "span", "spiral-day-dashboard__legend-swatch spiral-day-dashboard__legend-swatch--parallel");
    parallelDot.setAttribute?.("aria-hidden", "true");
    parallelSwatch.append(parallelDot, doc.createTextNode ? doc.createTextNode(messages.t("insights", "dashboard.legendParallel")) : (() => { const s = el(doc, "span"); s.textContent = messages.t("insights", "dashboard.legendParallel"); return s; })());
    rhythmLegend.append(activeSwatch, parallelSwatch);
    const rhythmMeta = el(doc, "span", "spiral-day-dashboard__meta");
    rhythmMeta.textContent = messages.t("insights", "dashboard.rhythmMeta", {
      peakHour: report.rhythm.peakHourLabel,
      parallel: formatDurationCompact(report.rhythm.totalParallelMinutes),
      peak: report.rhythm.peakConcurrency,
    });
    rhythmMetaWrap.append(rhythmLegend, rhythmMeta);
    rhythmHead.append(rhythmTitle, rhythmMetaWrap);

    const chart = el(doc, "div", "spiral-day-dashboard__rhythm-chart");
    const maxHourMins = Math.max(1, ...report.rhythm.hourlyBuckets.map((b) => b.activeMinutes));
    for (const bucket of report.rhythm.hourlyBuckets) {
      const col = el(doc, "div", "spiral-day-dashboard__rhythm-col");
      col.dataset.hour = String(bucket.hour);
      const activePct = Math.min(100, Math.round((bucket.activeMinutes / maxHourMins) * 100));
      const concPct = Math.min(activePct, Math.round((bucket.concurrentMinutes / maxHourMins) * 100));
      const activeBar = el(doc, "div", "spiral-day-dashboard__rhythm-active");
      activeBar.style.height = `${activePct}%`;
      const concBar = el(doc, "div", "spiral-day-dashboard__rhythm-concurrent");
      concBar.style.height = `${concPct}%`;
      col.append(activeBar, concBar);
      chart.append(col);
    }
    const axis = el(doc, "div", "spiral-day-dashboard__rhythm-axis");
    for (const tickLabel of ["00", "06", "12", "18", "23"]) {
      const tick = el(doc, "span", "spiral-day-dashboard__rhythm-tick");
      tick.textContent = tickLabel;
      axis.append(tick);
    }
    rhythmSec.append(rhythmHead, chart, axis);
    root.append(rhythmSec);

    // 5. Cross-Filtering Agent Distribution & Model Distribution
    const splitGrid = el(doc, "div", "spiral-day-dashboard__split-grid");

    const agentSec = el(doc, "section", "spiral-day-dashboard__section");
    const agentTitle = el(doc, "h3", "spiral-day-dashboard__section-title");
    agentTitle.textContent = messages.t("insights", "dashboard.agentsTitle");
    const agentList = el(doc, "ul", "spiral-day-dashboard__dist-list");
    const maxAgentVal = Math.max(
      1,
      ...report.agents.map((a) => (a.tokenDataAvailable && a.totalTokens ? a.totalTokens : a.dedupActiveMinutes)),
    );
    for (const row of report.agents) {
      const li = el(doc, "li", "spiral-day-dashboard__dist-row");
      li.dataset.filterProvider = row.provider;
      li.dataset.selected = String(filterProvider === row.provider);
      const visual = providerVisualMeta(row.provider);
      const tokText = row.tokenDataAvailable
        ? `${formatMetricTokens(row.totalTokens)}${row.sharePercent !== null ? ` (${row.sharePercent}%)` : ""}`
        : messages.t("insights", "dashboard.tokensUnavailable");
      const ratio = row.sharePercent !== null
        ? Math.max(4, Math.min(100, Math.round(row.sharePercent)))
        : Math.max(4, Math.min(100, Math.round(((row.totalTokens ?? row.dedupActiveMinutes) / maxAgentVal) * 100)));
      const fill = el(doc, "span", "spiral-day-dashboard__dist-fill");
      fill.style.width = `${ratio}%`;
      fill.style.backgroundColor = `var(${visual.colorVar}, ${visual.fallbackColor})`;
      fill.setAttribute?.("aria-hidden", "true");
      const label = el(doc, "span", "spiral-day-dashboard__dist-label");
      label.textContent = `${visual.label} · ${formatDurationCompact(row.dedupActiveMinutes)} · ${tokText} · ${row.sessionCount}`;
      li.append(fill, label);
      bind(li, "click", () => {
        filterProvider = filterProvider === row.provider ? undefined : row.provider;
        render();
      });
      agentList.append(li);
    }
    agentSec.append(agentTitle, agentList);

    const modelSec = el(doc, "section", "spiral-day-dashboard__section");
    const modelTitle = el(doc, "h3", "spiral-day-dashboard__section-title");
    modelTitle.textContent = messages.t("insights", "dashboard.modelsTitle");
    const modelList = el(doc, "ul", "spiral-day-dashboard__dist-list");
    const maxModelVal = Math.max(
      1,
      ...report.models.map((m) => (m.tokenDataAvailable && m.totalTokens ? m.totalTokens : m.dedupActiveMinutes)),
    );
    for (const row of report.models) {
      const li = el(doc, "li", "spiral-day-dashboard__dist-row");
      li.dataset.filterModel = row.model;
      li.dataset.selected = String(filterModel === row.model);
      const tokText = row.tokenDataAvailable
        ? formatMetricTokens(row.totalTokens)
        : messages.t("insights", "dashboard.tokensUnavailable");
      const cachePart = row.cacheHitRatePercent !== null
        ? messages.t("insights", "dashboard.cacheHitPart", { percent: row.cacheHitRatePercent })
        : "";
      const metricVal = row.tokenDataAvailable && row.totalTokens ? row.totalTokens : row.dedupActiveMinutes;
      const ratio = Math.max(4, Math.min(100, Math.round((metricVal / maxModelVal) * 100)));
      const fill = el(doc, "span", "spiral-day-dashboard__dist-fill spiral-day-dashboard__dist-fill--model");
      fill.style.width = `${ratio}%`;
      fill.setAttribute?.("aria-hidden", "true");
      const label = el(doc, "span", "spiral-day-dashboard__dist-label");
      label.textContent = messages.t("insights", "dashboard.modelRow", {
        model: row.model,
        tokens: tokText,
        cachePart,
        rounds: row.roundCount,
        duration: formatDurationCompact(row.dedupActiveMinutes),
      });
      li.append(fill, label);
      bind(li, "click", () => {
        filterModel = filterModel === row.model ? undefined : row.model;
        render();
      });
      modelList.append(li);
    }
    modelSec.append(modelTitle, modelList);

    splitGrid.append(agentSec, modelSec);
    root.append(splitGrid);

    // 6. Sortable Expandable Project Effort Table with Manual Re-Attribution
    const projSec = el(doc, "section", "spiral-day-dashboard__section");
    const projHead = el(doc, "div", "spiral-day-dashboard__section-head");
    const projTitle = el(doc, "h3", "spiral-day-dashboard__section-title");
    projTitle.textContent = messages.t("insights", "dashboard.projectsTitle");

    const sortBtns = el(doc, "div", "spiral-day-dashboard__sort-bar");
    const projSearchInput = el(doc, "input", "spiral-day-dashboard__project-search");
    projSearchInput.type = "search";
    projSearchInput.dataset.dashboardField = "project-search";
    projSearchInput.placeholder = messages.t("insights", "dashboard.searchProjects");
    projSearchInput.value = projectSearch;
    bind(projSearchInput, "input", () => {
      projectSearch = projSearchInput.value;
      render();
      const refocused = root.querySelector?.('[data-dashboard-field="project-search"]') as
        | (HTMLInputElement & { setSelectionRange?(s: number, e: number): void })
        | null;
      if (refocused) {
        refocused.focus?.();
        refocused.setSelectionRange?.(projectSearch.length, projectSearch.length);
      }
    });
    sortBtns.append(projSearchInput);

    const sortDefs: readonly [ProjectSortField, "dashboard.sortDuration" | "dashboard.sortTokens" | "dashboard.sortSessions" | "dashboard.sortName"][] = [
      ["duration", "dashboard.sortDuration"],
      ["tokens", "dashboard.sortTokens"],
      ["sessions", "dashboard.sortSessions"],
      ["name", "dashboard.sortName"],
    ];
    for (const [field, key] of sortDefs) {
      const btn = el(doc, "button", "spiral-day-dashboard__pill");
      btn.type = "button";
      btn.dataset.sortField = field;
      btn.dataset.active = String(sortField === field);
      btn.textContent = `${messages.t("insights", key)}${sortField === field ? (sortDirection === "desc" ? " ↓" : " ↑") : ""}`;
      bind(btn, "click", () => {
        if (sortField === field) sortDirection = sortDirection === "desc" ? "asc" : "desc";
        else {
          sortField = field;
          sortDirection = field === "name" ? "asc" : "desc";
        }
        render();
      });
      sortBtns.append(btn);
    }
    projHead.append(projTitle, sortBtns);
    projSec.append(projHead);

    const projectNames = [...new Set(report.projects.map((p) => p.projectName))];
    const normalizedSearch = projectSearch.trim().toLowerCase();
    const filteredProjects = normalizedSearch
      ? report.projects.filter((p) => p.projectName.toLowerCase().includes(normalizedSearch))
      : report.projects;
    const TOP_PROJECTS_LIMIT = 10;
    const visibleProjects =
      showAllProjects || normalizedSearch.length > 0
        ? filteredProjects
        : filteredProjects.slice(0, TOP_PROJECTS_LIMIT);

    const projList = el(doc, "div", "spiral-day-dashboard__projects");
    for (const proj of visibleProjects) {
      const card = el(doc, "div", "spiral-day-dashboard__project-row");
      card.dataset.projectName = proj.projectName;
      const isExpanded = expandedProjects.has(proj.projectName);
      card.dataset.expanded = String(isExpanded);

      const rowHead = el(doc, "div", "spiral-day-dashboard__project-head");
      const toggleBtn = el(doc, "button", "spiral-day-dashboard__project-toggle");
      toggleBtn.type = "button";
      toggleBtn.dataset.projectToggle = proj.projectName;
      const tokText = proj.tokenDataAvailable
        ? formatMetricTokens(proj.totalTokens)
        : messages.t("insights", "dashboard.tokensUnavailable");
      toggleBtn.textContent = `${isExpanded ? "▾" : "▸"} ${proj.projectName} · ${formatDurationCompact(proj.dedupActiveMinutes)} · ${tokText} · ${proj.sessionCount}`;
      bind(toggleBtn, "click", () => {
        if (expandedProjects.has(proj.projectName)) expandedProjects.delete(proj.projectName);
        else expandedProjects.add(proj.projectName);
        render();
      });
      rowHead.append(toggleBtn);

      const isUnassigned =
        proj.projectName === "Unassigned workspace" || proj.projectName === "未归属工作区";
      if (options.onOpenProjectPage && !isUnassigned) {
        const openBtn = el(doc, "button", "spiral-day-dashboard__mini-btn");
        openBtn.type = "button";
        openBtn.dataset.openProject = proj.projectName;
        openBtn.textContent = messages.t("insights", "dashboard.openPage");
        bind(openBtn, "click", () => void options.onOpenProjectPage?.(proj.projectName, proj.workspacePath));
        rowHead.append(openBtn);
      }
      card.append(rowHead);

      if (isExpanded) {
        const drill = el(doc, "div", "spiral-day-dashboard__drilldown");
        for (const dayGroup of proj.dayGroups) {
          const dayWrap = el(doc, "div", "spiral-day-dashboard__drill-day");
          const dayLbl = el(doc, "strong");
          dayLbl.textContent = `${dayGroup.dateKey} · ${formatDurationCompact(dayGroup.activeMinutes)}`;
          dayWrap.append(dayLbl);

          for (const sRef of dayGroup.sessions) {
            const sRow = el(doc, "div", "spiral-day-dashboard__drill-session");
            const sBtn = el(doc, "button", "spiral-day-dashboard__link-btn");
            sBtn.type = "button";
            sBtn.textContent = `[${sRef.provider}] ${sRef.title}`;
            bind(sBtn, "click", () => {
              if (sRef.boundNotePath) void options.onJumpToSession?.(sRef.boundNotePath, sRef.boundBlockId);
            });
            sRow.append(sBtn);

            if (options.onOverrideProjectAttribution) {
              const sel = el(doc, "select", "spiral-day-dashboard__override-select");
              sel.dataset.overrideSession = sRef.sessionId;
              const placeholderOpt = el(doc, "option");
              placeholderOpt.value = "";
              placeholderOpt.textContent = messages.t("insights", "dashboard.reassignProject");
              sel.append(placeholderOpt);
              for (const candidate of projectNames) {
                if (candidate === proj.projectName) continue;
                const opt = el(doc, "option");
                opt.value = candidate;
                opt.textContent = candidate;
                sel.append(opt);
              }
              bind(sel, "change", () => {
                if (sel.value) {
                  void options.onOverrideProjectAttribution?.(sRef.sessionId, sel.value);
                }
              });
              sRow.append(sel);
            }
            dayWrap.append(sRow);
          }
          drill.append(dayWrap);
        }
        card.append(drill);
      }

      projList.append(card);
    }
    projSec.append(projList);
    if (normalizedSearch.length === 0 && filteredProjects.length > TOP_PROJECTS_LIMIT) {
      const moreBtn = el(doc, "button", "spiral-day-dashboard__btn spiral-day-dashboard__show-all-btn");
      moreBtn.type = "button";
      moreBtn.dataset.dashboardAction = "toggle-all-projects";
      moreBtn.textContent = showAllProjects
        ? messages.t("insights", "dashboard.collapseProjects")
        : messages.t("insights", "dashboard.showAllProjects", { count: filteredProjects.length });
      bind(moreBtn, "click", () => {
        showAllProjects = !showAllProjects;
        render();
      });
      projSec.append(moreBtn);
    }
    root.append(projSec);
  };

  const unsubRuntime = options.runtime.subscribe(() => render());
  const unsubLocale = messages.subscribe(() => render());
  render();

  return Object.freeze({
    setLocale(locale: string) {
      if (!destroyed) messages.setLocale(locale);
    },
    rerender() {
      render();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubRuntime();
      unsubLocale();
      clearCleanups();
      root.replaceChildren();
      root.classList.remove("spiral-day-dashboard");
    },
  });
}
