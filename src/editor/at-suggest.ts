import {
  EditorSuggest,
  type App,
  type Editor,
  type EditorPosition,
  type EditorSuggestContext,
  type EditorSuggestTriggerInfo,
  type TFile,
} from "obsidian";
import type { InstalledProviderStatus } from "../agent-deck/collectors/builtin-registry";
import type { AgentProviderId, CustomAcpProviderEntry, EffortLevel } from "../core/v2-types";
import { kanbanNamespace, type KanbanMessages } from "./fractal-kanban";
import { createMessages } from "../i18n/resolver";
import type { BlockWriteOutcome, BlockWriteQueue, JournalTextPort } from "../workspace/block-write-queue";
import { normalizeFuzzyPriorityInMarkdown } from "../workspace/journal-writer";

export interface AtSuggestCandidate {
  readonly insertText: string;
  readonly displayLabel: string;
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly badge?: string;
  readonly installed: boolean;
}

export interface AtTriggerMatch {
  readonly startCh: number;
  readonly endCh: number;
  readonly query: string;
}

type AtSuggestPresetBadgeKey =
  | "atSuggest.recommended"
  | "atSuggest.default"
  | "atSuggest.reasoning"
  | "atSuggest.multimodal";

interface CuratedPresetDefinition {
  readonly insertText: string;
  readonly displayLabel: string;
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly effort?: EffortLevel;
  readonly badgeKey?: AtSuggestPresetBadgeKey;
}

const CURATED_PRESETS: readonly CuratedPresetDefinition[] = Object.freeze([
  Object.freeze({
    insertText: "@claude/opus-5-5/high",
    displayLabel: "@claude/opus-5-5/high",
    provider: "claude",
    model: "opus-5-5",
    effort: "high",
    badgeKey: "atSuggest.recommended",
  }),
  Object.freeze({
    insertText: "@claude/sonnet-4-6/medium",
    displayLabel: "@claude/sonnet-4-6/medium",
    provider: "claude",
    model: "sonnet-4-6",
    effort: "medium",
    badgeKey: "atSuggest.default",
  }),
  Object.freeze({
    insertText: "@codex/gpt-5.3-codex/high",
    displayLabel: "@codex/gpt-5.3-codex/high",
    provider: "codex",
    model: "gpt-5.3-codex",
    effort: "high",
    badgeKey: "atSuggest.reasoning",
  }),
  Object.freeze({
    insertText: "@antigravity/gemini-3-pro",
    displayLabel: "@antigravity/gemini-3-pro",
    provider: "antigravity",
    model: "gemini-3-pro",
    badgeKey: "atSuggest.multimodal",
  }),
  Object.freeze({
    insertText: "@gemini-cli/gemini-2.5-pro",
    displayLabel: "@gemini-cli/gemini-2.5-pro",
    provider: "gemini-cli",
    model: "gemini-2.5-pro",
  }),
  Object.freeze({
    insertText: "@deepseek-harness/deepseek-r2/high",
    displayLabel: "@deepseek-harness/deepseek-r2/high",
    provider: "deepseek-harness",
    model: "deepseek-r2",
    effort: "high",
  }),
]);

/**
 * Pure matcher for `@` and `@agent/...` trigger tokens before the cursor on the current line.
 * Ignores tokens inside inline backtick code spans or email-like tokens (`foo@bar`).
 */
export function matchAtTrigger(lineText: string, cursorCh: number): AtTriggerMatch | undefined {
  const safeEnd = Math.min(Math.max(0, cursorCh), lineText.length);
  const beforeCursor = lineText.slice(0, safeEnd);

  // Skip if cursor is inside an odd number of backticks (inline code span)
  const backticks = (beforeCursor.match(/`/g) ?? []).length;
  if (backticks % 2 === 1) return undefined;

  const match = /(?:^|[\s([（【])(@([a-zA-Z0-9._/-]*))$/.exec(beforeCursor);
  if (!match?.[1]) return undefined;
  const rawToken = match[1];
  const startCh = safeEnd - rawToken.length;
  return Object.freeze({
    startCh,
    endCh: safeEnd,
    query: (match[2] ?? "").toLowerCase(),
  });
}

/**
 * Builds the ranked `@agent/model/effort` completion candidate list from curated presets,
 * detected local CLIs, and user-configured custom ACP agents.
 */
export function buildAtSuggestCandidates(
  installedProviders: readonly InstalledProviderStatus[],
  customAcpProviders: readonly CustomAcpProviderEntry[] = [],
  query = "",
  locale = "zh-CN",
): readonly AtSuggestCandidate[] {
  const messages = createMessages({
    locale,
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;
  const installedSet = new Set(
    installedProviders.filter((p) => p.installed).map((p) => p.catalog.id),
  );
  const candidates: AtSuggestCandidate[] = [];
  const seen = new Set<string>();

  for (const preset of CURATED_PRESETS) {
    seen.add(preset.insertText.toLowerCase());
    const { badgeKey, ...rest } = preset;
    candidates.push(
      Object.freeze({
        ...rest,
        ...(badgeKey ? { badge: messages.t("kanban", badgeKey) } : {}),
        installed: installedSet.has(preset.provider),
      }),
    );
  }

  for (const status of installedProviders) {
    const base = `@${status.catalog.id}`;
    if (!seen.has(base.toLowerCase())) {
      seen.add(base.toLowerCase());
      candidates.push(
        Object.freeze({
          insertText: base,
          displayLabel: `${base} · ${status.catalog.displayName}`,
          provider: status.catalog.id,
          ...(status.installed ? { badge: messages.t("kanban", "atSuggest.installed") } : {}),
          installed: status.installed,
        }),
      );
    }
  }

  for (const acp of customAcpProviders) {
    if (!acp.enabled) continue;
    const base = `@${acp.id}`;
    if (seen.has(base.toLowerCase())) continue;
    seen.add(base.toLowerCase());
    candidates.push(
      Object.freeze({
        insertText: base,
        displayLabel: `${base} · ${acp.displayName}`,
        provider: acp.id,
        badge: acp.sshHost ? "SSH ACP" : "ACP",
        installed: true,
      }),
    );
  }

  const lowerQ = query.trim().toLowerCase();
  const filtered = lowerQ
    ? candidates.filter(
        (c) =>
          c.insertText.toLowerCase().includes(lowerQ)
          || c.displayLabel.toLowerCase().includes(lowerQ)
          || c.provider.toLowerCase().includes(lowerQ),
      )
    : candidates;

  return Object.freeze(
    [...filtered].sort((a, b) => {
      if (a.installed !== b.installed) return a.installed ? -1 : 1;
      return 0;
    }),
  );
}

/**
 * Normalizes quick fuzzy priority entries (`- todo a ...`, `- todoa ...`, `- [ ] b ...`, `- a ...`
 * under `todos:`) atomically when the user leaves a line, via `BlockWriteQueue`.
 */
export async function normalizeLineOnLeave(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  lineNumber: number,
  underTodosSection = false,
  expectedLineText?: string,
): Promise<BlockWriteOutcome<Readonly<{ priority?: "A" | "B" | "C" }>>> {
  return queue.mutate(port, path, (current) =>
    normalizeFuzzyPriorityInMarkdown(current, lineNumber, {
      underTodosSection,
      ...(expectedLineText !== undefined ? { expectedLineText } : {}),
    }),
  );
}

export interface AgentAtSuggestDependencies {
  readonly app: App;
  readonly getInstalledProviders: () => readonly InstalledProviderStatus[];
  readonly getCustomAcpProviders: () => readonly CustomAcpProviderEntry[];
  readonly getLocale?: () => string;
}

/**
 * Obsidian native EditorSuggest for inline `@agent` and `@agent/model/effort` completion (`M01`).
 */
export class AgentAtEditorSuggest extends EditorSuggest<AtSuggestCandidate> {
  readonly #deps: AgentAtSuggestDependencies;

  constructor(deps: AgentAtSuggestDependencies) {
    super(deps.app);
    this.#deps = deps;
  }

  override onTrigger(
    cursor: EditorPosition,
    editor: Editor,
    _file: TFile | null,
  ): EditorSuggestTriggerInfo | null {
    const lineText = editor.getLine(cursor.line);
    const matched = matchAtTrigger(lineText, cursor.ch);
    if (!matched) return null;
    return {
      start: { line: cursor.line, ch: matched.startCh },
      end: { line: cursor.line, ch: matched.endCh },
      query: matched.query,
    };
  }

  override getSuggestions(context: EditorSuggestContext): AtSuggestCandidate[] {
    return [
      ...buildAtSuggestCandidates(
        this.#deps.getInstalledProviders(),
        this.#deps.getCustomAcpProviders(),
        context.query,
        this.#deps.getLocale?.() ?? "zh-CN",
      ),
    ];
  }

  override renderSuggestion(value: AtSuggestCandidate, el: HTMLElement): void {
    const doc = el.ownerDocument;
    el.classList.add("spiral-day-at-suggest-item");
    const label = doc.createElement("span");
    label.className = "spiral-day-at-suggest-label";
    label.textContent = value.displayLabel;
    el.append(label);
    if (value.badge) {
      const badge = doc.createElement("span");
      badge.className = "spiral-day-at-suggest-badge";
      badge.textContent = value.badge;
      el.append(badge);
    }
  }

  override selectSuggestion(value: AtSuggestCandidate): void {
    if (!this.context) return;
    const { editor, start, end } = this.context;
    editor.replaceRange(`${value.insertText} `, start, end);
  }
}
