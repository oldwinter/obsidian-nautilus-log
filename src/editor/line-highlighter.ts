import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

/**
 * Dispatches a 0-based line number to pulse-highlight in the Daily Note editor (`null` clears).
 */
export const highlightLineEffect = StateEffect.define<number | null>();

const pulseLineDecoration = Decoration.line({
  class: "spiral-day-cm-line-pulse",
});

export const lineHighlighterField: StateField<DecorationSet> = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(highlightLineEffect)) {
        if (effect.value === null) {
          next = Decoration.none;
        } else {
          const oneBased = Math.min(Math.max(1, effect.value + 1), tr.state.doc.lines);
          const line = tr.state.doc.line(oneBased);
          next = Decoration.set([pulseLineDecoration.range(line.from)]);
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function createLineHighlighterExtension(): Extension {
  return lineHighlighterField;
}

/**
 * Briefly highlights a 0-based line inside a CodeMirror 6 `EditorView`,
 * returning a disposer that immediately clears the timer and decoration.
 */
export function pulseHighlightEditorLine(
  view: Pick<EditorView, "dispatch"> & Partial<Pick<EditorView, "dom">>,
  lineNumber: number,
  durationMs = 1_600,
): () => void {
  view.dispatch({ effects: highlightLineEffect.of(Math.max(0, Math.floor(lineNumber))) });
  let cleared = false;
  const clear = (): void => {
    if (cleared) return;
    cleared = true;
    if (view.dom && !view.dom.isConnected) return;
    try {
      view.dispatch({ effects: highlightLineEffect.of(null) });
    } catch {
      // EditorView may have been detached or destroyed before the pulse elapsed
    }
  };
  const timer = setTimeout(clear, Math.max(50, durationMs));
  return () => {
    clearTimeout(timer);
    clear();
  };
}
