import {
  Notice,
  PluginSettingTab,
  Setting,
  type App,
  type Plugin,
  type SettingDefinitionItem,
} from "obsidian";
import {
  ignoredHostDailyNoteFormat,
  interpretDailyNoteSetting,
  type DailyNoteSettingField,
} from "./daily-note-setting";
import { renderEmptyPlanGuidance, renderPlanMissingGuidance } from "../ui/onboarding/first-run";
import type { HostDailyNoteSeed, PluginSettings } from "../runtime/plugin-data";
import type { RuntimePlanProjection } from "../runtime/projection-runtime";
import type { RuntimeSnapshot } from "../runtime/snapshots";
import {
  settingsOnboardingChanged,
  settingsOnboardingExecutionKey,
  settingsOnboardingKind,
  type SettingsOnboardingKind,
} from "./settings-onboarding";
import { SCHEDULE_PRESETS } from "../core/spiral-v2";
import type { RecordViewMode, SchedulePresetId, TimingWriteStyle, V2Settings } from "../core/v2-types";
import { kanbanNamespace, type KanbanMessages } from "../editor/fractal-kanban";
import { createMessages } from "../i18n/resolver";
import { agentDeckNamespace, type AgentDeckMessages } from "../ui/deck/deck-view";
import { insightsNamespace, type InsightsMessages } from "../ui/dreaming/memory-review-modal";
import type { ExecutionCatalog } from "../i18n/locales/en/execution";
import type { ExecutionMessages } from "../ui/execution/shared-controls";

export interface ExternalAgentConfigSnippet {
  readonly client: string;
  readonly configPathHint: string;
  readonly snippet: string;
}

/**
 * Generates ready-to-copy local read-only MCP / CLI snippets exposing `scripts/context-layer-query.mjs`
 * to external coding agents (Claude Code, Codex, Cursor, Antigravity, Gemini CLI, OpenCode, DeepSeek Harness).
 */
export function buildExternalAgentConfigSnippets(
  vaultPath: string,
  scriptPath = "scripts/context-layer-query.mjs",
  memoryFolder = "记忆",
): readonly ExternalAgentConfigSnippet[] {
  const args = [scriptPath, "--mcp", "--vault", vaultPath, "--memory-folder", memoryFolder];
  const mcpServerEntry = {
    command: "node",
    args,
  };
  const jsonBlock = JSON.stringify({ mcpServers: { "spiral-day-context": mcpServerEntry } }, null, 2);
  const tomlBlock = [
    "[mcp_servers.spiral-day-context]",
    'command = "node"',
    `args = ${JSON.stringify(args)}`,
  ].join("\n");
  const cliCmd = `node ${JSON.stringify(scriptPath)} --vault ${JSON.stringify(vaultPath)} --memory-folder ${JSON.stringify(memoryFolder)} --query "<your query>" --json`;

  return Object.freeze([
    Object.freeze({
      client: "Claude Code",
      configPathHint: "~/.claude.json / .mcp.json",
      snippet: jsonBlock,
    }),
    Object.freeze({
      client: "Codex",
      configPathHint: "~/.codex/config.toml",
      snippet: tomlBlock,
    }),
    Object.freeze({
      client: "Cursor",
      configPathHint: "~/.cursor/mcp.json",
      snippet: jsonBlock,
    }),
    Object.freeze({
      client: "Antigravity",
      configPathHint: "~/.gemini/antigravity/mcp_config.json",
      snippet: jsonBlock,
    }),
    Object.freeze({
      client: "Gemini CLI",
      configPathHint: "~/.gemini/settings.json",
      snippet: jsonBlock,
    }),
    Object.freeze({
      client: "OpenCode",
      configPathHint: "~/.config/opencode/opencode.json",
      snippet: JSON.stringify(
        {
          mcp: {
            "spiral-day-context": {
              type: "local",
              command: ["node", ...args],
            },
          },
        },
        null,
        2,
      ),
    }),
    Object.freeze({
      client: "DeepSeek Harness",
      configPathHint: "CLI read-only query command",
      snippet: cliCmd,
    }),
  ]);
}

export interface V2SettingsTabBridge {
  readonly settings: () => V2Settings;
  readonly update: (patch: Partial<V2Settings>) => Promise<V2Settings>;
}

export interface ExecutionSettingsDependencies {
  readonly app: App;
  readonly plugin: Plugin;
  readonly messages: ExecutionMessages;
  readonly settings: () => PluginSettings;
  readonly update: (patch: Partial<PluginSettings>) => Promise<void>;
  readonly setExecutionEnabled: (enabled: boolean) => Promise<boolean>;
  readonly onLocaleChanged: () => void;
  readonly onExecutionChanged: (enabled: boolean) => void;
  readonly insertPrimaryPlan?: () => void | Promise<void>;
  readonly planSnapshot?: () => RuntimeSnapshot<RuntimePlanProjection> | undefined;
  readonly subscribePlan?: (
    listener: (snapshot: RuntimeSnapshot<RuntimePlanProjection>) => void,
  ) => () => void;
  readonly hostDailyNote?: () => HostDailyNoteSeed | undefined;
  readonly v2?: V2SettingsTabBridge;
  readonly onError?: (error: unknown) => void;
}

const CHART_START = [5, 6, 7, 8] as const;
const CHART_END = [18, 19, 20, 21, 22, 23, 24] as const;
const LEGEND_LENGTH = [14, 16, 18, 20, 22, 24, 26, 28] as const;
const DEFAULT_DURATION = [5, 10, 15, 20, 25, 30, 45, 60] as const;
const POMO_THRESHOLD = [15, 20, 25, 30, 45, 50, 60, 90] as const;
type SettingsMessageKey = Extract<keyof ExecutionCatalog, `settings.${string}`>;

function choices(values: readonly number[]): Record<string, string> {
  return Object.fromEntries(values.map((value) => [String(value), String(value)]));
}

function numericMinutes(value: string, fallback: number): number | undefined {
  if (value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : fallback;
}

export class SpiralDaySettingTab extends PluginSettingTab {
  readonly #dependencies: ExecutionSettingsDependencies;
  #displayGeneration = 0;
  #unsubscribePlan: (() => void) | undefined;
  #onboardingKind: SettingsOnboardingKind | undefined;

  constructor(dependencies: ExecutionSettingsDependencies) {
    super(dependencies.app, dependencies.plugin);
    this.#dependencies = dependencies;
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    return [];
  }

  override display(): void {
    this.#stopWatchingOnboarding();
    const generation = ++this.#displayGeneration;
    const { containerEl } = this;
    containerEl.replaceChildren();
    const heading = containerEl.ownerDocument.createElement("h2");
    heading.textContent = this.#dependencies.messages.t("execution", "settings.title");
    containerEl.append(heading);
    this.#appendOnboarding(containerEl);
    this.#watchOnboarding();
    const current = this.#dependencies.settings();

    new Setting(containerEl)
      .setName(this.#dependencies.messages.t("execution", "settings.language"))
      .addDropdown((dropdown) => dropdown
        .addOptions({ en: "English", zh: "简体中文" })
        .setValue(current.language)
        .onChange((value) => this.#run(generation, async () => {
          await this.#dependencies.update({ language: value === "zh" ? "zh" : "en" });
          this.#dependencies.messages.setLocale(value);
          this.#dependencies.onLocaleChanged();
          this.#displayIfCurrent(generation);
        })));

    this.#select(containerEl, "settings.chartStart", current.chartStartHour, CHART_START,
      (value) => ({ chartStartHour: value }),
      async (value) => {
        const v2 = this.#dependencies.v2;
        if (!v2) return;
        const latest = this.#dependencies.settings();
        const prevPreset = v2.settings().schedulePreset;
        await v2.update({
          schedulePreset: "custom",
          customStartHour: value,
          customEndHour: latest.chartEndHour,
        });
        if (prevPreset !== "custom") this.#displayIfCurrent(generation);
      });
    this.#select(containerEl, "settings.chartEnd", current.chartEndHour, CHART_END,
      (value) => ({ chartEndHour: value }),
      async (value) => {
        const v2 = this.#dependencies.v2;
        if (!v2) return;
        const latest = this.#dependencies.settings();
        const prevPreset = v2.settings().schedulePreset;
        await v2.update({
          schedulePreset: "custom",
          customStartHour: latest.chartStartHour,
          customEndHour: value,
        });
        if (prevPreset !== "custom") this.#displayIfCurrent(generation);
      });
    this.#text(containerEl, "settings.componentPrefix", current.componentPrefix,
      (value) => ({ componentPrefix: value }), "settings.componentPrefixDesc");
    this.#select(containerEl, "settings.legendLength", current.legendMaxLength, LEGEND_LENGTH,
      (value) => ({ legendMaxLength: value }));
    this.#select(containerEl, "settings.defaultDuration", current.defaultDurationMinutes, DEFAULT_DURATION,
      (value) => ({ defaultDurationMinutes: value }));
    this.#text(containerEl, "settings.urgentTrigger", current.urgentTrigger,
      (value) => ({ urgentTrigger: value.replace(/\s/gu, "") }));

    new Setting(containerEl)
      .setName(this.#dependencies.messages.t("execution", "settings.executionEnabled"))
      .setDesc(this.#dependencies.messages.t("execution", "settings.executionEnabledDesc"))
      .addToggle((toggle) => toggle
        .setValue(current.executionEnabled)
        .onChange((enabled) => {
          toggle.setDisabled(true);
          this.#run(generation, async () => {
            const accepted = await this.#dependencies.setExecutionEnabled(enabled);
            if (generation === this.#displayGeneration) {
              toggle.setValue(accepted ? enabled : !enabled);
            }
            this.#dependencies.onExecutionChanged(accepted ? enabled : !enabled);
            this.#displayIfCurrent(generation);
          });
        }));

    if (current.executionEnabled) {
      new Setting(containerEl)
        .setName(this.#dependencies.messages.t("execution", "settings.keepTimingFirst"))
        .addToggle((toggle) => toggle
          .setValue(current.keepTimingFirst)
          .onChange((value) => this.#run(generation, () => this.#dependencies.update({ keepTimingFirst: value }))));
      this.#select(containerEl, "settings.pomoThreshold", current.pomoThresholdMinutes, POMO_THRESHOLD,
        (value) => ({ pomoThresholdMinutes: value }));
      this.#numeric(containerEl, "settings.recentRetention", current.recentRetentionMinutes, 45,
        (value) => ({ recentRetentionMinutes: value }));
      this.#numeric(containerEl, "settings.forgottenWarning", current.forgottenWarningMinutes, 120,
        (value) => ({ forgottenWarningMinutes: value }));
    }

    this.#dailyNoteText(containerEl, "folder", current.dailyNoteFolder);
    this.#dailyNoteText(containerEl, "format", current.dailyNoteFormat);
    const ignoredHostFormat = ignoredHostDailyNoteFormat(this.#dependencies.hostDailyNote?.());
    if (ignoredHostFormat !== undefined) {
      const hint = containerEl.ownerDocument.createElement("p");
      hint.className = "spiral-day-settings-host-ignored";
      hint.textContent = this.#dependencies.messages.t(
        "execution",
        "settings.dailyNoteFormatHostIgnored",
        { format: ignoredHostFormat },
      );
      containerEl.append(hint);
    }
    this.#appendV2AgentDeckSettings(containerEl, generation);
  }

  #appendV2AgentDeckSettings(containerEl: HTMLElement, generation: number): void {
    const v2 = this.#dependencies.v2;
    if (!v2) return;
    const deckMessages = createMessages({
      locale: this.#dependencies.messages.locale,
      namespaces: { agentDeck: agentDeckNamespace },
    }) as unknown as AgentDeckMessages;
    const current = v2.settings();

    const sectionHeading = containerEl.ownerDocument.createElement("h3");
    sectionHeading.textContent = deckMessages.t("agentDeck", "settings.sectionTitle");
    containerEl.append(sectionHeading);

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.schedulePreset"))
      .setDesc(deckMessages.t("agentDeck", "settings.schedulePresetDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          custom: deckMessages.t("agentDeck", "settings.scheduleCustom"),
          "early-bird": deckMessages.t("agentDeck", "settings.scheduleEarlyBird"),
          standard: deckMessages.t("agentDeck", "settings.scheduleStandard"),
          "night-owl": deckMessages.t("agentDeck", "settings.scheduleNightOwl"),
        })
        .setValue(current.schedulePreset)
        .onChange((value) => this.#run(generation, async () => {
          const nextPreset: SchedulePresetId =
            value === "early-bird" || value === "standard" || value === "night-owl" || value === "custom"
              ? value
              : "custom";
          if (nextPreset === "custom") {
            const base = this.#dependencies.settings();
            await v2.update({
              schedulePreset: "custom",
              customStartHour: base.chartStartHour,
              customEndHour: base.chartEndHour,
            });
          } else {
            const presetCfg = SCHEDULE_PRESETS[nextPreset];
            await v2.update({
              schedulePreset: nextPreset,
              dayCutoffHour: presetCfg.cutoffHour,
            });
          }
          this.#displayIfCurrent(generation);
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.dayCutoffHour"))
      .setDesc(deckMessages.t("agentDeck", "settings.dayCutoffHourDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          "0": "00:00",
          "1": "01:00",
          "2": "02:00",
          "3": "03:00",
          "4": "04:00",
          "5": "05:00",
          "6": "06:00",
        })
        .setValue(String(Math.max(0, Math.min(6, current.dayCutoffHour))))
        .onChange((value) => this.#run(generation, async () => {
          const nextCutoff = Number.parseInt(value, 10);
          if (!Number.isInteger(nextCutoff) || nextCutoff < 0 || nextCutoff > 6) return;
          const active = v2.settings();
          if (active.schedulePreset !== "custom" && nextCutoff !== SCHEDULE_PRESETS[active.schedulePreset].cutoffHour) {
            const presetCfg = SCHEDULE_PRESETS[active.schedulePreset];
            await v2.update({
              schedulePreset: "custom",
              customStartHour: presetCfg.startHour,
              customEndHour: presetCfg.endHour,
              dayCutoffHour: nextCutoff,
            });
            const v1Patch: Partial<PluginSettings> = {};
            if (CHART_START.includes(presetCfg.startHour as PluginSettings["chartStartHour"])) {
              (v1Patch as { chartStartHour?: PluginSettings["chartStartHour"] }).chartStartHour =
                presetCfg.startHour as PluginSettings["chartStartHour"];
            }
            if (CHART_END.includes(presetCfg.endHour as PluginSettings["chartEndHour"])) {
              (v1Patch as { chartEndHour?: PluginSettings["chartEndHour"] }).chartEndHour =
                presetCfg.endHour as PluginSettings["chartEndHour"];
            }
            if (Object.keys(v1Patch).length > 0) {
              await this.#dependencies.update(v1Patch);
            }
            this.#displayIfCurrent(generation);
          } else {
            await v2.update({ dayCutoffHour: nextCutoff });
          }
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.agentDeckEnabled"))
      .setDesc(deckMessages.t("agentDeck", "settings.agentDeckEnabledDesc"))
      .addToggle((toggle) => toggle
        .setValue(current.agentDeckEnabled)
        .onChange((value) => this.#run(generation, async () => {
          await v2.update({ agentDeckEnabled: value });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.passiveAutoLog"))
      .setDesc(deckMessages.t("agentDeck", "settings.passiveAutoLogDesc"))
      .addToggle((toggle) => toggle
        .setValue(current.passiveAutoLogEnabled)
        .onChange((value) => this.#run(generation, async () => {
          await v2.update({ passiveAutoLogEnabled: value });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.verbosity"))
      .setDesc(deckMessages.t("agentDeck", "settings.verbosityDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          concise: deckMessages.t("agentDeck", "settings.verbosityConcise"),
          standard: deckMessages.t("agentDeck", "settings.verbosityStandard"),
          detailed: deckMessages.t("agentDeck", "settings.verbosityDetailed"),
        })
        .setValue(current.recordVerbosity)
        .onChange((value) => this.#run(generation, async () => {
          const next: V2Settings["recordVerbosity"] =
            value === "concise" || value === "detailed" ? value : "standard";
          await v2.update({ recordVerbosity: next });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.timingWriteStyle"))
      .setDesc(deckMessages.t("agentDeck", "settings.timingWriteStyleDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          "child-block": deckMessages.t("agentDeck", "settings.timingChildBlock"),
          "inline-prefix": deckMessages.t("agentDeck", "settings.timingInlinePrefix"),
        })
        .setValue(current.timingWriteStyle)
        .onChange((value) => this.#run(generation, async () => {
          const next: TimingWriteStyle = value === "inline-prefix" ? "inline-prefix" : "child-block";
          await v2.update({ timingWriteStyle: next });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.archiveNotePath"))
      .setDesc(deckMessages.t("agentDeck", "settings.archiveNotePathDesc"))
      .addText((text) => text
        .setValue(current.archiveNotePath)
        .onChange((value) => this.#run(generation, async () => {
          if (value.trim().length > 0) await v2.update({ archiveNotePath: value.trim() });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.archiveInsertOrder"))
      .setDesc(deckMessages.t("agentDeck", "settings.archiveInsertOrderDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          top: deckMessages.t("agentDeck", "settings.archiveInsertOrderTop"),
          bottom: deckMessages.t("agentDeck", "settings.archiveInsertOrderBottom"),
        })
        .setValue(current.archiveInsertOrder)
        .onChange((value) => this.#run(generation, async () => {
          await v2.update({ archiveInsertOrder: value === "bottom" ? "bottom" : "top" });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.notifyOnWaiting"))
      .setDesc(deckMessages.t("agentDeck", "settings.notifyOnWaitingDesc"))
      .addToggle((toggle) => toggle
        .setValue(current.notifyOnWaiting)
        .onChange((value) => this.#run(generation, async () => {
          await v2.update({ notifyOnWaiting: value });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.notifyOnReview"))
      .setDesc(deckMessages.t("agentDeck", "settings.notifyOnReviewDesc"))
      .addToggle((toggle) => toggle
        .setValue(current.notifyOnReview)
        .onChange((value) => this.#run(generation, async () => {
          await v2.update({ notifyOnReview: value });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.sessionLinkClickAction"))
      .setDesc(deckMessages.t("agentDeck", "settings.sessionLinkClickActionDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          deck: deckMessages.t("agentDeck", "settings.sessionLinkDeck"),
          "terminal-resume": deckMessages.t("agentDeck", "settings.sessionLinkTerminalResume"),
          ask: deckMessages.t("agentDeck", "settings.sessionLinkAsk"),
        })
        .setValue(current.sessionLinkClickAction)
        .onChange((value) => this.#run(generation, async () => {
          const next: V2Settings["sessionLinkClickAction"] =
            value === "terminal-resume" || value === "ask" ? value : "deck";
          await v2.update({ sessionLinkClickAction: next });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.defaultOrganizeGroupMode"))
      .setDesc(deckMessages.t("agentDeck", "settings.defaultOrganizeGroupModeDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          status: deckMessages.t("agentDeck", "settings.organizeStatus"),
          "status-detailed": deckMessages.t("agentDeck", "settings.organizeStatusDetailed"),
          rounds: deckMessages.t("agentDeck", "settings.organizeRounds"),
        })
        .setValue(current.defaultOrganizeGroupMode)
        .onChange((value) => this.#run(generation, async () => {
          const next: V2Settings["defaultOrganizeGroupMode"] =
            value === "status-detailed" || value === "rounds" ? value : "status";
          await v2.update({ defaultOrganizeGroupMode: next });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.longReplyFolder"))
      .setDesc(deckMessages.t("agentDeck", "settings.longReplyFolderDesc"))
      .addText((text) => text
        .setValue(current.longReplyFolder)
        .onChange((value) => this.#run(generation, async () => {
          if (value.trim().length > 0) await v2.update({ longReplyFolder: value.trim() });
        })));

    new Setting(containerEl)
      .setName(deckMessages.t("agentDeck", "settings.dispatchTimeout"))
      .setDesc(deckMessages.t("agentDeck", "settings.dispatchTimeoutDesc"))
      .addText((text) => text
        .setValue(String(Math.round((current.dispatchTimeoutMs ?? 900_000) / 60_000)))
        .onChange((value) => this.#run(generation, async () => {
          const mins = Number.parseInt(value.trim(), 10);
          if (Number.isFinite(mins) && mins >= 1 && mins <= 120) {
            await v2.update({ dispatchTimeoutMs: mins * 60_000 });
          }
        })));

    const insightMessages = createMessages({
      locale: this.#dependencies.messages.locale,
      namespaces: { insights: insightsNamespace },
    }) as unknown as InsightsMessages;
    const kanbanMessages = createMessages({
      locale: this.#dependencies.messages.locale,
      namespaces: { kanban: kanbanNamespace },
    }) as unknown as KanbanMessages;

    new Setting(containerEl)
      .setName(insightMessages.t("insights", "settings.defaultRecordView"))
      .setDesc(insightMessages.t("insights", "settings.defaultRecordViewDesc"))
      .addDropdown((dropdown) => dropdown
        .addOptions({
          outline: kanbanMessages.t("kanban", "records.viewOutline"),
          table: kanbanMessages.t("kanban", "records.viewTable"),
          cards: kanbanMessages.t("kanban", "records.viewCards"),
          timeline: kanbanMessages.t("kanban", "records.viewTimeline"),
        })
        .setValue(current.defaultRecordView)
        .onChange((value) => this.#run(generation, async () => {
          const next: RecordViewMode =
            value === "table" || value === "cards" || value === "timeline" ? value : "outline";
          await v2.update({ defaultRecordView: next });
        })));

    new Setting(containerEl)
      .setName(insightMessages.t("insights", "settings.defaultPomoMinutes"))
      .setDesc(insightMessages.t("insights", "settings.defaultPomoMinutesDesc"))
      .addText((text) => text
        .setValue(String(current.defaultPomodoroMinutes))
        .onChange((value) => this.#run(generation, async () => {
          const mins = Number.parseInt(value.trim(), 10);
          if (Number.isFinite(mins) && mins >= 1 && mins <= 180) {
            await v2.update({ defaultPomodoroMinutes: mins });
          }
        })));

    new Setting(containerEl)
      .setName(insightMessages.t("insights", "settings.unboundInsertHeading"))
      .setDesc(insightMessages.t("insights", "settings.unboundInsertHeadingDesc"))
      .addText((text) => text
        .setValue(current.unboundInsertHeading)
        .onChange((value) => this.#run(generation, async () => {
          if (value.trim().length > 0) await v2.update({ unboundInsertHeading: value.trim() });
        })));

    new Setting(containerEl)
      .setName(insightMessages.t("insights", "settings.dreamingEnabled"))
      .setDesc(insightMessages.t("insights", "settings.dreamingEnabledDesc"))
      .addToggle((toggle) => toggle
        .setValue(current.dreamingEnabled)
        .onChange((value) => this.#run(generation, async () => {
          await v2.update({ dreamingEnabled: value });
        })));

    new Setting(containerEl)
      .setName(insightMessages.t("insights", "settings.memoryFolder"))
      .setDesc(insightMessages.t("insights", "settings.memoryFolderDesc"))
      .addText((text) => text
        .setValue(current.memoryFolder)
        .onChange((value) => this.#run(generation, async () => {
          if (value.trim().length > 0) await v2.update({ memoryFolder: value.trim() });
        })));

    new Setting(containerEl)
      .setName(insightMessages.t("insights", "settings.securityAuditPath"))
      .setDesc(insightMessages.t("insights", "settings.securityAuditPathDesc"))
      .addText((text) => text
        .setValue(current.securityAuditNotePath)
        .onChange((value) => this.#run(generation, async () => {
          if (value.trim().length > 0) await v2.update({ securityAuditNotePath: value.trim() });
        })));

    new Setting(containerEl)
      .setName(insightMessages.t("insights", "settings.menuBarBridge"))
      .setDesc(insightMessages.t("insights", "settings.menuBarBridgeDesc"))
      .addToggle((toggle) => toggle
        .setValue(current.menuBarBridgeEnabled)
        .onChange((value) => this.#run(generation, async () => {
          await v2.update({ menuBarBridgeEnabled: value });
        })));

    // External Agent Access (MCP / CLI) snippet generator
    const extSec = containerEl.ownerDocument.createElement("section");
    extSec.className = "spiral-day-ext-access";
    const extHeading = containerEl.ownerDocument.createElement("h4");
    extHeading.textContent = insightMessages.t("insights", "settings.extAccessTitle");
    const extDesc = containerEl.ownerDocument.createElement("p");
    extDesc.textContent = insightMessages.t("insights", "settings.extAccessDesc");
    extSec.append(extHeading, extDesc);

    const adapter = this.#dependencies.app.vault.adapter as unknown as { basePath?: string } | undefined;
    const vaultRoot = adapter?.basePath ?? "<VAULT_PATH>";
    const snippets = buildExternalAgentConfigSnippets(
      vaultRoot,
      "<SPIRAL_DAY_REPO>/scripts/context-layer-query.mjs",
      current.memoryFolder,
    );
    for (const item of snippets) {
      const details = containerEl.ownerDocument.createElement("details");
      const summary = containerEl.ownerDocument.createElement("summary");
      summary.className = "spiral-day-ext-access__summary";
      const summaryLabel = containerEl.ownerDocument.createElement("span");
      summaryLabel.textContent = `${item.client} (${item.configPathHint})`;
      const copyBtn = containerEl.ownerDocument.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "spiral-day-ext-access__copy-btn";
      copyBtn.textContent = insightMessages.t("insights", "settings.copySnippet");
      copyBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const clip = containerEl.ownerDocument.defaultView?.navigator?.clipboard;
        void Promise.resolve(clip?.writeText(item.snippet)).then(() => {
          new Notice(insightMessages.t("insights", "settings.snippetCopied"), 2_500);
        });
      });
      summary.append(summaryLabel, copyBtn);
      const pre = containerEl.ownerDocument.createElement("pre");
      pre.className = "spiral-day-ext-access__code";
      pre.textContent = item.snippet;
      details.append(summary, pre);
      extSec.append(details);
    }
    containerEl.append(extSec);
  }

  override hide(): void {
    this.#stopWatchingOnboarding();
    this.#displayGeneration += 1;
    super.hide();
  }

  #appendOnboarding(container: HTMLElement): void {
    const kind = settingsOnboardingKind(this.#dependencies.planSnapshot?.());
    this.#onboardingKind = kind;
    // In v2 Journal Mode, pure daily Markdown works without legacy HTML plan markers.
    if (kind === "missing" && this.#dependencies.v2?.settings().journalModeEnabled !== false) {
      return;
    }
    const card = container.ownerDocument.createElement("section");
    card.className = "spiral-day-settings-onboarding";
    const title = container.ownerDocument.createElement("h3");
    title.textContent = this.#dependencies.messages.t("execution", "settings.onboardingTitle");
    card.append(title);
    const intro = this.#dependencies.messages.t("execution", "settings.onboardingDetail");
    if (kind === "ready") {
      const detail = container.ownerDocument.createElement("p");
      detail.className = "spiral-day-onboarding__intro";
      detail.textContent = intro;
      card.append(detail);
    } else if (kind === "empty") {
      const detail = container.ownerDocument.createElement("p");
      detail.className = "spiral-day-onboarding__intro";
      detail.textContent = intro;
      card.append(detail);
      renderEmptyPlanGuidance(card, this.#dependencies.messages);
    } else if (kind === "missing") {
      renderPlanMissingGuidance(card, this.#dependencies.messages, {
        intro,
        ...(this.#dependencies.insertPrimaryPlan
          ? { onInsertPrimaryPlan: this.#dependencies.insertPrimaryPlan }
          : {}),
      });
    } else {
      const status = container.ownerDocument.createElement("p");
      status.className = "spiral-day-onboarding__intro";
      status.textContent = kind === "loading"
        ? this.#dependencies.messages.t("execution", "plan.loading")
        : this.#dependencies.messages.t("execution", "plan.unavailable");
      card.append(status);
      if (kind === "unavailable") {
        const detail = container.ownerDocument.createElement("p");
        detail.className = "spiral-day-onboarding__intro";
        detail.textContent = this.#dependencies.messages.t("execution", "plan.unavailableDetail");
        card.append(detail);
      }
    }
    const execution = container.ownerDocument.createElement("p");
    execution.textContent = this.#dependencies.messages.t(
      "execution",
      settingsOnboardingExecutionKey(this.#dependencies.settings().executionEnabled),
    );
    card.append(execution);
    container.append(card);
  }

  #watchOnboarding(): void {
    const subscribe = this.#dependencies.subscribePlan;
    if (!subscribe) return;
    this.#unsubscribePlan = subscribe((snapshot) => {
      if (!settingsOnboardingChanged(this.#onboardingKind, snapshot)) return;
      this.display();
    });
  }

  #stopWatchingOnboarding(): void {
    this.#unsubscribePlan?.();
    this.#unsubscribePlan = undefined;
  }

  #select<Key extends keyof PluginSettings, Value extends PluginSettings[Key] & number>(
    container: HTMLElement,
    label: SettingsMessageKey,
    current: Value,
    values: readonly Value[],
    patch: (value: Value) => Pick<PluginSettings, Key>,
    afterUpdate?: (value: Value) => void | Promise<void>,
  ): void {
    const generation = this.#displayGeneration;
    new Setting(container)
      .setName(this.#dependencies.messages.t("execution", label))
      .addDropdown((dropdown) => dropdown
        .addOptions(choices(values))
        .setValue(String(current))
        .onChange((value) => this.#run(generation, async () => {
          const numeric = Number(value) as Value;
          await this.#dependencies.update(patch(numeric));
          if (afterUpdate) await afterUpdate(numeric);
        })));
  }

  #text<Key extends keyof PluginSettings>(
    container: HTMLElement,
    label: SettingsMessageKey,
    current: string,
    patch: (value: string) => Pick<PluginSettings, Key>,
    description?: SettingsMessageKey,
  ): void {
    const generation = this.#displayGeneration;
    const setting = new Setting(container)
      .setName(this.#dependencies.messages.t("execution", label));
    if (description) setting.setDesc(this.#dependencies.messages.t("execution", description));
    setting.addText((text) => text
      .setValue(current)
      .onChange((value) => this.#run(generation, () => this.#dependencies.update(patch(value)))));
  }

  #dailyNoteText(
    container: HTMLElement,
    field: DailyNoteSettingField,
    current: string,
  ): void {
    const generation = this.#displayGeneration;
    const label = field === "folder" ? "settings.dailyNoteFolder" : "settings.dailyNoteFormat";
    const description = field === "folder" ? "settings.dailyNoteFolderDesc" : "settings.dailyNoteFormatDesc";
    const key = field === "folder" ? "dailyNoteFolder" : "dailyNoteFormat";
    const setting = new Setting(container)
      .setName(this.#dependencies.messages.t("execution", label))
      .setDesc(this.#dependencies.messages.t("execution", description));
    setting.addText((text) => {
      text.setValue(current);
      const persistIfAccepted = (submitted: string, finalize: boolean): void => {
        const result = interpretDailyNoteSetting(field, submitted);
        if (result.kind === "accept") {
          if (result.value !== this.#dependencies.settings()[key]) {
            this.#run(generation, () => this.#dependencies.update({ [key]: result.value }));
          }
          if (finalize && result.value !== text.inputEl.value) text.setValue(result.value);
          return;
        }
        if (!finalize) return;
        text.setValue(this.#dependencies.settings()[key]);
        new Notice(this.#dependencies.messages.t("execution", result.notice), 6_000);
      };
      text.onChange((value) => persistIfAccepted(value, false));
      text.inputEl.addEventListener("blur", () => persistIfAccepted(text.inputEl.value, true));
    });
  }

  #numeric<Key extends keyof PluginSettings>(
    container: HTMLElement,
    label: SettingsMessageKey,
    current: number,
    fallback: number,
    patch: (value: number) => Pick<PluginSettings, Key>,
  ): void {
    const generation = this.#displayGeneration;
    new Setting(container)
      .setName(this.#dependencies.messages.t("execution", label))
      .addText((text) => text
        .setValue(String(current))
        .onChange((raw) => {
          const value = numericMinutes(raw, fallback);
          if (value === undefined) return;
          this.#run(generation, () => this.#dependencies.update(patch(value)));
        }));
  }

  #displayIfCurrent(generation: number): void {
    if (generation === this.#displayGeneration) this.display();
  }

  #run(generation: number, operation: () => void | Promise<void>): void {
    if (generation !== this.#displayGeneration) return;
    void Promise.resolve().then(operation).catch(this.#dependencies.onError);
  }
}
