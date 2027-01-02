export interface TriPaneHighlightEvent {
  readonly path: string;
  readonly lineNumber: number;
  readonly timestampEpochMs: number;
}

export interface TriPaneSyncEvent {
  readonly reason: "journal-mutated" | "sessions-updated" | "manual-refresh";
  readonly path?: string;
  readonly lineNumber?: number;
  readonly timestampEpochMs: number;
}

export interface TriPaneCoordinatorOptions {
  /** Coalescing window in ms (clamped to <= 100ms for responsive tri-pane sync). */
  readonly debounceMs?: number;
  readonly onOpenLine?: (path: string, lineNumber: number) => void | Promise<void>;
  readonly now?: () => number;
}

/**
 * Coalesced reactive event hub coordinating the 3 live panes (`M11`):
 *   Spiral Day Planner  <-->  Daily Note Editor (CM6)  <-->  Agent Deck Sidebar
 *
 * - Coalesces burst mutations within `<= 100ms` so all panes refresh once without flicker.
 * - Routes cross-pane jumps (`[原文]`, inner-track click, session click) to open the note
 *   and trigger a brief CM6 line-highlight pulse.
 * - Disposes every timer and subscriber deterministically on plugin unload.
 */
export class TriPaneCoordinator {
  readonly #debounceMs: number;
  readonly #onOpenLine: ((path: string, lineNumber: number) => void | Promise<void>) | undefined;
  readonly #now: () => number;
  readonly #plannerListeners = new Set<(event: TriPaneSyncEvent) => void>();
  readonly #deckListeners = new Set<(event: TriPaneSyncEvent) => void>();
  readonly #highlightListeners = new Set<(event: TriPaneHighlightEvent) => void>();
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #pendingEvent: TriPaneSyncEvent | undefined;
  #disposed = false;

  constructor(options: TriPaneCoordinatorOptions = {}) {
    const raw = options.debounceMs ?? 50;
    this.#debounceMs = Math.max(0, Math.min(100, Math.floor(raw)));
    this.#onOpenLine = options.onOpenLine;
    this.#now = options.now ?? (() => Date.now());
  }

  get debounceMs(): number {
    return this.#debounceMs;
  }

  get hasPendingFlush(): boolean {
    return this.#flushTimer !== undefined;
  }

  subscribePlanner(listener: (event: TriPaneSyncEvent) => void): () => void {
    if (this.#disposed) return () => undefined;
    this.#plannerListeners.add(listener);
    return () => {
      this.#plannerListeners.delete(listener);
    };
  }

  subscribeDeck(listener: (event: TriPaneSyncEvent) => void): () => void {
    if (this.#disposed) return () => undefined;
    this.#deckListeners.add(listener);
    return () => {
      this.#deckListeners.delete(listener);
    };
  }

  subscribeHighlight(listener: (event: TriPaneHighlightEvent) => void): () => void {
    if (this.#disposed) return () => undefined;
    this.#highlightListeners.add(listener);
    return () => {
      this.#highlightListeners.delete(listener);
    };
  }

  notifyJournalMutated(path: string, lineNumber?: number): void {
    if (this.#disposed) return;
    this.#scheduleFlush(
      Object.freeze({
        reason: "journal-mutated",
        path,
        ...(lineNumber !== undefined ? { lineNumber } : {}),
        timestampEpochMs: this.#now(),
      }),
    );
  }

  notifySessionsUpdated(): void {
    if (this.#disposed) return;
    this.#scheduleFlush(
      Object.freeze({
        reason: "sessions-updated",
        timestampEpochMs: this.#now(),
      }),
    );
  }

  flushNow(): void {
    if (this.#disposed) return;
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    const event = this.#pendingEvent;
    this.#pendingEvent = undefined;
    if (!event) return;
    for (const listener of [...this.#plannerListeners]) listener(event);
    for (const listener of [...this.#deckListeners]) listener(event);
  }

  async navigateToJournalLine(path: string, lineNumber: number): Promise<void> {
    if (this.#disposed) return;
    const safeLine = Math.max(0, Math.floor(lineNumber));
    await this.#onOpenLine?.(path, safeLine);
    if (this.#disposed) return;
    const highlight: TriPaneHighlightEvent = Object.freeze({
      path,
      lineNumber: safeLine,
      timestampEpochMs: this.#now(),
    });
    for (const listener of [...this.#highlightListeners]) listener(highlight);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    this.#pendingEvent = undefined;
    this.#plannerListeners.clear();
    this.#deckListeners.clear();
    this.#highlightListeners.clear();
  }

  #scheduleFlush(event: TriPaneSyncEvent): void {
    if (
      this.#pendingEvent?.reason === "journal-mutated"
      && event.reason === "sessions-updated"
    ) {
      this.#pendingEvent = Object.freeze({
        ...this.#pendingEvent,
        timestampEpochMs: event.timestampEpochMs,
      });
    } else {
      this.#pendingEvent = event;
    }
    if (this.#debounceMs === 0) {
      this.flushNow();
      return;
    }
    if (this.#flushTimer !== undefined) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.flushNow();
    }, this.#debounceMs);
  }
}
