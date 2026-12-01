import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import type { JournalDocument } from "../core/v2-types";
import { parseJournalDocumentCached } from "../workspace/journal-parser";

/**
 * Dispatched when the active note path changes without changing document text.
 */
export const setJournalPathEffect = StateEffect.define<string>();

/**
 * Shared refresh signal for CM6 decoration `StateField`s driven by external stores
 * (Agent Deck sessions, ACP dispatch jobs, Kanban expansion, Record View mode).
 */
export const refreshJournalWidgetsEffect = StateEffect.define<void>();

/**
 * Shared CM6 `StateField<JournalDocument>` that parses the active document once
 * on creation, document change, or explicit path change — NEVER on cursor-only
 * or viewport-only transactions.
 */
export function createJournalDocField(
  getActiveFilePath: (state?: EditorState) => string | undefined,
  onParse?: (path: string) => void,
): StateField<JournalDocument> {
  const parse = (path: string, state: EditorState): JournalDocument => {
    onParse?.(path);
    return parseJournalDocumentCached(path, state.doc.toString());
  };

  return StateField.define<JournalDocument>({
    create(state) {
      return parse(getActiveFilePath(state) ?? "", state);
    },
    update(value, tr) {
      const pathEffect = tr.effects.find((effect) => effect.is(setJournalPathEffect));
      const nextPath = pathEffect ? pathEffect.value : (getActiveFilePath(tr.state) ?? value.path);
      if (tr.docChanged || pathEffect !== undefined || nextPath !== value.path) {
        return parse(nextPath, tr.state);
      }
      return value;
    },
  });
}
