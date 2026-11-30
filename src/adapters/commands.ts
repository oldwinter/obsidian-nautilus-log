import type { Command, Plugin } from "obsidian";

export interface ExecutionCommandTitles {
  readonly focusCurrent: string;
  readonly clockOut: string;
  readonly locatePrimary: string;
}

export interface ExecutionCommandDependencies {
  readonly plugin: Plugin;
  readonly titles: () => ExecutionCommandTitles;
  readonly focusCurrent: () => void | Promise<void>;
  readonly clockOut: () => void | Promise<void>;
  readonly locatePrimary: () => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export class ExecutionCommandRegistry {
  readonly #dependencies: ExecutionCommandDependencies;
  readonly #registered: string[] = [];

  constructor(dependencies: ExecutionCommandDependencies) {
    this.#dependencies = dependencies;
  }

  get active(): boolean {
    return this.#registered.length > 0;
  }

  start(): void {
    if (this.active) return;
    const titles = this.#dependencies.titles();
    const commands: readonly Omit<Command, "id">[] = [
      {
        name: titles.focusCurrent,
        icon: "timer",
        callback: () => this.#run(this.#dependencies.focusCurrent),
      },
      {
        name: titles.clockOut,
        icon: "square",
        callback: () => this.#run(this.#dependencies.clockOut),
      },
      {
        name: titles.locatePrimary,
        icon: "locate-fixed",
        callback: () => this.#run(this.#dependencies.locatePrimary),
      },
    ];
    commands.forEach((command, index) => {
      const id = `execution-${index + 1}`;
      this.#dependencies.plugin.addCommand({
        id,
        ...command,
      });
      this.#registered.push(id);
    });
  }

  refresh(): void {
    if (!this.active) return;
    this.stop();
    this.start();
  }

  stop(): void {
    for (const id of this.#registered.splice(0)) {
      this.#dependencies.plugin.removeCommand(id);
    }
  }

  #run(action: () => void | Promise<void>): void {
    void Promise.resolve().then(action).catch(this.#dependencies.onError);
  }
}

export interface V2JournalCommandTitles {
  readonly organizeLayout: string;
  readonly archiveCompletedAi: string;
  readonly togglePomodoro: string;
  readonly confirmReviewTask: string;
  readonly openAgentDeck?: string;
  readonly scanAgentSessions?: string;
  readonly togglePassiveAutoLog?: string;
  readonly openWorkbench?: string;
  readonly dispatchActiveTask?: string;
  readonly toggleFractalKanban?: string;
  readonly dreamingReview?: string;
  readonly memoryHealth?: string;
  readonly openDashboard?: string;
  readonly copyCollaborationBrief?: string;
  readonly securityReplay7d?: string;
  readonly securityReplay30d?: string;
  readonly recomputeGuardrailCache?: string;
  readonly toggleStatusPopover?: string;
}

export interface V2JournalCommandDependencies {
  readonly plugin: Plugin;
  readonly titles: () => V2JournalCommandTitles;
  readonly organizeLayout: () => void | Promise<void>;
  readonly archiveCompletedAi: () => void | Promise<void>;
  readonly togglePomodoro: () => void | Promise<void>;
  readonly confirmReviewTask: () => void | Promise<void>;
  readonly openAgentDeck?: () => void | Promise<void>;
  readonly scanAgentSessions?: () => void | Promise<void>;
  readonly togglePassiveAutoLog?: () => void | Promise<void>;
  readonly openWorkbench?: () => void | Promise<void>;
  readonly dispatchActiveTask?: () => void | Promise<void>;
  readonly toggleFractalKanban?: () => void | Promise<void>;
  readonly dreamingReview?: () => void | Promise<void>;
  readonly memoryHealth?: () => void | Promise<void>;
  readonly openDashboard?: () => void | Promise<void>;
  readonly copyCollaborationBrief?: () => void | Promise<void>;
  readonly securityReplay7d?: () => void | Promise<void>;
  readonly securityReplay30d?: () => void | Promise<void>;
  readonly recomputeGuardrailCache?: () => void | Promise<void>;
  readonly toggleStatusPopover?: () => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

/**
 * Separate command registry for Spiral Day v2 journal, Pomodoro, and Agent Deck commands,
 * keeping `ExecutionCommandRegistry` strictly invariant for v1 contracts (`TC-UP-CMD-01`).
 */
export class V2JournalCommandRegistry {
  readonly #dependencies: V2JournalCommandDependencies;
  readonly #registered: string[] = [];

  constructor(dependencies: V2JournalCommandDependencies) {
    this.#dependencies = dependencies;
  }

  get active(): boolean {
    return this.#registered.length > 0;
  }

  start(): void {
    if (this.active) return;
    const titles = this.#dependencies.titles();
    const entries: Command[] = [
      {
        id: "v2-organize-layout",
        name: titles.organizeLayout,
        icon: "list-ordered",
        callback: () => this.#run(this.#dependencies.organizeLayout),
      },
      {
        id: "v2-archive-completed-ai",
        name: titles.archiveCompletedAi,
        icon: "archive",
        callback: () => this.#run(this.#dependencies.archiveCompletedAi),
      },
      {
        id: "v2-toggle-pomodoro",
        name: titles.togglePomodoro,
        icon: "timer",
        callback: () => this.#run(this.#dependencies.togglePomodoro),
      },
      {
        id: "v2-confirm-review-task",
        name: titles.confirmReviewTask,
        icon: "check-circle",
        callback: () => this.#run(this.#dependencies.confirmReviewTask),
      },
    ];
    if (this.#dependencies.openAgentDeck && titles.openAgentDeck) {
      const action = this.#dependencies.openAgentDeck;
      entries.push({
        id: "v2-open-agent-deck",
        name: titles.openAgentDeck,
        icon: "bot",
        callback: () => this.#run(action),
      });
    }
    if (this.#dependencies.scanAgentSessions && titles.scanAgentSessions) {
      const action = this.#dependencies.scanAgentSessions;
      entries.push({
        id: "v2-scan-agent-sessions",
        name: titles.scanAgentSessions,
        icon: "refresh-cw",
        callback: () => this.#run(action),
      });
    }
    if (this.#dependencies.togglePassiveAutoLog && titles.togglePassiveAutoLog) {
      const action = this.#dependencies.togglePassiveAutoLog;
      entries.push({
        id: "v2-toggle-passive-auto-log",
        name: titles.togglePassiveAutoLog,
        icon: "sparkles",
        callback: () => this.#run(action),
      });
    }
    if (this.#dependencies.openWorkbench && titles.openWorkbench) {
      const action = this.#dependencies.openWorkbench;
      entries.push({
        id: "v2-open-workbench",
        name: titles.openWorkbench,
        icon: "layout-grid",
        callback: () => this.#run(action),
      });
    }
    if (this.#dependencies.dispatchActiveTask && titles.dispatchActiveTask) {
      const action = this.#dependencies.dispatchActiveTask;
      entries.push({
        id: "v2-dispatch-active-task",
        name: titles.dispatchActiveTask,
        icon: "send",
        callback: () => this.#run(action),
      });
    }
    if (this.#dependencies.toggleFractalKanban && titles.toggleFractalKanban) {
      const action = this.#dependencies.toggleFractalKanban;
      entries.push({
        id: "v2-toggle-fractal-kanban",
        name: titles.toggleFractalKanban,
        icon: "columns",
        callback: () => this.#run(action),
      });
    }
    const optionalWave4: readonly Readonly<{
      readonly id: string;
      readonly title: string | undefined;
      readonly icon: string;
      readonly action: (() => void | Promise<void>) | undefined;
    }>[] = [
      { id: "v2-dreaming-review", title: titles.dreamingReview, icon: "brain", action: this.#dependencies.dreamingReview },
      { id: "v2-memory-health", title: titles.memoryHealth, icon: "heart-pulse", action: this.#dependencies.memoryHealth },
      { id: "v2-open-dashboard", title: titles.openDashboard, icon: "bar-chart-2", action: this.#dependencies.openDashboard },
      { id: "v2-copy-collab-brief", title: titles.copyCollaborationBrief, icon: "clipboard-copy", action: this.#dependencies.copyCollaborationBrief },
      { id: "v2-security-replay-7d", title: titles.securityReplay7d, icon: "shield-alert", action: this.#dependencies.securityReplay7d },
      { id: "v2-security-replay-30d", title: titles.securityReplay30d, icon: "shield-check", action: this.#dependencies.securityReplay30d },
      { id: "v2-recompute-guardrail-cache", title: titles.recomputeGuardrailCache, icon: "refresh-ccw", action: this.#dependencies.recomputeGuardrailCache },
      { id: "v2-toggle-status-popover", title: titles.toggleStatusPopover, icon: "pin", action: this.#dependencies.toggleStatusPopover },
    ];
    for (const item of optionalWave4) {
      if (item.action && item.title) {
        const fn = item.action;
        entries.push({
          id: item.id,
          name: item.title,
          icon: item.icon,
          callback: () => this.#run(fn),
        });
      }
    }
    for (const command of entries) {
      this.#dependencies.plugin.addCommand(command);
      this.#registered.push(command.id);
    }
  }

  refresh(): void {
    if (!this.active) return;
    this.stop();
    this.start();
  }

  stop(): void {
    for (const id of this.#registered.splice(0)) {
      this.#dependencies.plugin.removeCommand(id);
    }
  }

  #run(action: () => void | Promise<void>): void {
    void Promise.resolve().then(action).catch(this.#dependencies.onError);
  }
}
