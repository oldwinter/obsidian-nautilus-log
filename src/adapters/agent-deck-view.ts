import {
  ItemView,
  setIcon,
  type App,
  type IconName,
  type WorkspaceLeaf,
} from "obsidian";
import { createMessages } from "../i18n/resolver";
import {
  agentDeckNamespace,
  mountAgentDeckSurface,
  type AgentDeckMessages,
  type AgentDeckSurface,
  type AgentDeckSurfaceOptions,
} from "../ui/deck/deck-view";

export const AGENT_DECK_VIEW_TYPE = "spiral-day-agent-deck";

export interface AgentDeckItemViewDependencies extends Omit<AgentDeckSurfaceOptions, "locale"> {
  readonly locale?: () => string;
  readonly subscribeLocale?: (listener: (locale: string) => void) => () => void;
  readonly subscribeSettings?: (listener: () => void) => () => void;
}

export class AgentDeckItemView extends ItemView {
  readonly #deps: AgentDeckItemViewDependencies;
  #surface: AgentDeckSurface | undefined;
  #localeUnsubscribe: (() => void) | undefined;
  #settingsUnsubscribe: (() => void) | undefined;

  constructor(leaf: WorkspaceLeaf, deps: AgentDeckItemViewDependencies) {
    super(leaf);
    this.#deps = deps;
  }

  focusSession(sessionId: string): void {
    this.#surface?.focusSession?.(sessionId);
  }

  rerender(): void {
    this.#surface?.rerender();
  }

  override getViewType(): string {
    return AGENT_DECK_VIEW_TYPE;
  }

  override getDisplayText(): string {
    const messages = createMessages({
      locale: this.#deps.locale?.() ?? "zh-CN",
      namespaces: { agentDeck: agentDeckNamespace },
    }) as unknown as AgentDeckMessages;
    return messages.t("agentDeck", "view.title");
  }

  override getIcon(): IconName {
    return "bot";
  }

  protected override async onOpen(): Promise<void> {
    this.#teardown();
    this.contentEl.replaceChildren();
    this.contentEl.classList.add("spiral-day-agent-deck-view");
    const root = this.contentEl.ownerDocument.createElement("div");
    this.contentEl.append(root);
    this.#surface = mountAgentDeckSurface(root, {
      ...this.#deps,
      locale: this.#deps.locale?.() ?? "zh-CN",
      renderIcon: (btn, icon) => setIcon(btn, icon),
    });
    this.#localeUnsubscribe = this.#deps.subscribeLocale?.((locale) => {
      this.#surface?.setLocale(locale);
      (this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
    });
    this.#settingsUnsubscribe = this.#deps.subscribeSettings?.(() => {
      this.#surface?.rerender();
    });
  }

  protected override async onClose(): Promise<void> {
    this.#teardown();
    this.contentEl.classList.remove("spiral-day-agent-deck-view");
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

export function createAgentDeckViewFactory(
  deps: AgentDeckItemViewDependencies,
): (leaf: WorkspaceLeaf) => AgentDeckItemView {
  return (leaf) => new AgentDeckItemView(leaf, deps);
}

export async function openAgentDeckView(app: App): Promise<WorkspaceLeaf | undefined> {
  const existing = app.workspace.getLeavesOfType(AGENT_DECK_VIEW_TYPE);
  const leaf = existing[0] ?? app.workspace.getRightLeaf(false) ?? app.workspace.getLeaf("tab");
  if (!leaf) return undefined;
  await leaf.setViewState({
    type: AGENT_DECK_VIEW_TYPE,
    active: true,
  });
  await app.workspace.revealLeaf(leaf);
  app.workspace.setActiveLeaf(leaf, { focus: true });
  return leaf;
}
