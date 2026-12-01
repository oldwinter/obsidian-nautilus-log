import {
  ItemView,
  type App,
  type IconName,
  type WorkspaceLeaf,
} from "obsidian";
import {
  mountDashboardSurface,
  type DashboardSurface,
  type DashboardSurfaceOptions,
} from "../ui/dashboard/dashboard-view";

export const DASHBOARD_VIEW_TYPE = "spiral-day-collaboration-dashboard";

export interface DashboardItemViewDependencies extends Omit<DashboardSurfaceOptions, "locale"> {
  readonly locale?: () => string;
  readonly subscribeLocale?: (listener: (locale: string) => void) => () => void;
  readonly subscribeSettings?: (listener: () => void) => () => void;
}

export class CollaborationDashboardItemView extends ItemView {
  readonly #deps: DashboardItemViewDependencies;
  #surface: DashboardSurface | undefined;
  #localeUnsubscribe: (() => void) | undefined;
  #settingsUnsubscribe: (() => void) | undefined;

  constructor(leaf: WorkspaceLeaf, deps: DashboardItemViewDependencies) {
    super(leaf);
    this.#deps = deps;
  }

  override getViewType(): string {
    return DASHBOARD_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "AI Collaboration Review";
  }

  override getIcon(): IconName {
    return "bar-chart-2";
  }

  protected override async onOpen(): Promise<void> {
    this.#teardown();
    this.contentEl.replaceChildren();
    this.contentEl.classList.add("spiral-day-dashboard-view");
    const root = this.contentEl.ownerDocument.createElement("div");
    this.contentEl.append(root);
    this.#surface = mountDashboardSurface(root, {
      ...this.#deps,
      locale: this.#deps.locale?.() ?? "zh-CN",
    });
    this.#localeUnsubscribe = this.#deps.subscribeLocale?.((locale) => {
      this.#surface?.setLocale(locale);
    });
    this.#settingsUnsubscribe = this.#deps.subscribeSettings?.(() => {
      this.#surface?.rerender();
    });
  }

  protected override async onClose(): Promise<void> {
    this.#teardown();
    this.contentEl.classList.remove("spiral-day-dashboard-view");
  }

  #teardown(): void {
    this.#localeUnsubscribe?.();
    this.#localeUnsubscribe = undefined;
    this.#settingsUnsubscribe?.();
    this.#settingsUnsubscribe = undefined;
    this.#surface?.destroy();
    this.#surface = undefined;
  }
}

export function createDashboardViewFactory(
  deps: DashboardItemViewDependencies,
): (leaf: WorkspaceLeaf) => CollaborationDashboardItemView {
  return (leaf) => new CollaborationDashboardItemView(leaf, deps);
}

export async function openDashboardView(app: App): Promise<WorkspaceLeaf | undefined> {
  const existing = app.workspace.getLeavesOfType(DASHBOARD_VIEW_TYPE);
  const leaf = existing[0] ?? app.workspace.getLeaf("tab");
  if (!leaf) return undefined;
  await leaf.setViewState({
    type: DASHBOARD_VIEW_TYPE,
    active: true,
  });
  await app.workspace.revealLeaf(leaf);
  app.workspace.setActiveLeaf(leaf, { focus: true });
  return leaf;
}
