import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";

import {
  createRecordViewsExtension,
  RecordViewStateStore,
} from "../../src/editor/record-views.ts";
import { interceptLivePreviewSessionLink } from "../../src/editor/inline-widgets.ts";

interface CollectedDecoration {
  readonly from: number;
  readonly to: number;
  readonly block: boolean;
  readonly isReplace: boolean;
}

function collectDecorations(state: EditorState): CollectedDecoration[] {
  const found: CollectedDecoration[] = [];
  for (const provider of state.facet(EditorView.decorations)) {
    if (typeof provider === "function") continue;
    const iter = (provider as DecorationSet).iter();
    while (iter.value) {
      const spec = (iter.value.spec ?? {}) as { block?: boolean };
      found.push({
        from: iter.from,
        to: iter.to,
        block: Boolean(spec.block),
        isReplace: iter.to > iter.from,
      });
      iter.next();
    }
  }
  return found;
}

test("R2-P2-1: concise - 💬 histories replace every raw conclusion line in Live Preview", () => {
  const path = "2026-12-02.md";
  const markdown = [
    "- DOING @claude 简略任务 ^task-concise",
    "  - 💬 @claude 结论一",
    "  - 💬 @claude 结论二",
    "  - 💬 @claude 结论三",
  ].join("\n");
  const store = new RecordViewStateStore({ defaultMode: "table", defaultCollapsed: true });
  const state = EditorState.create({
    doc: markdown,
    selection: { anchor: 0 },
    extensions: [
      createRecordViewsExtension({
        stateStore: store,
        getActiveFilePath: () => path,
        getLocale: () => "zh-CN",
        onTogglePin: () => undefined,
      }),
    ],
  });

  const replacements = collectDecorations(state).filter((decoration) => decoration.isReplace);
  assert.equal(replacements.length, 1, "one block replace must cover the whole conclusion block");
  const [replace] = replacements;
  assert.ok(replace);
  assert.equal(replace.from, state.doc.line(2).from);
  assert.equal(replace.to, state.doc.line(4).to);
  assert.equal(
    markdown.slice(replace.from, replace.to),
    ["  - 💬 @claude 结论一", "  - 💬 @claude 结论二", "  - 💬 @claude 结论三"].join("\n"),
    "the replace range must cover all 3 `- 💬` lines with no raw bullet left behind",
  );
});

test("R2-P2-4: Live Preview click routing never hijacks a sibling external link or wikilink", () => {
  const lineText = "- Check [Google](https://google.com) and [Claude: demo](agent-deck://session/claude/s1)";
  const opened: string[] = [];
  let prevented = 0;

  const invoke = (
    textContent: string,
    column: number | null,
  ): boolean => {
    const span = { closest: () => ({ textContent }), textContent };
    return interceptLivePreviewSessionLink(
      {
        target: span,
        button: 0,
        clientX: 0,
        clientY: 0,
        preventDefault: () => {
          prevented += 1;
        },
        stopPropagation: () => undefined,
      },
      {
        state: {
          doc: {
            lines: 1,
            lineAt: () => ({ number: 1, from: 0, text: lineText }),
          },
        },
        ...(column === null ? {} : { posAtCoords: () => column }),
      },
      (sessionId) => opened.push(sessionId),
    );
  };

  // Clicking the Google label lands inside another Markdown link: never intercept.
  assert.equal(invoke("Google", lineText.indexOf("Google")), false);
  assert.deepEqual(opened, []);
  assert.equal(prevented, 0);

  // Clicking the agent-deck label is covered by the link span itself.
  assert.equal(invoke("Claude: demo", lineText.indexOf("Claude: demo")), true);
  assert.deepEqual(opened, ["s1"]);

  // A rendered-label edge that lands outside the source range still resolves by exact label text.
  assert.equal(invoke("Claude: demo", lineText.length + 5), true);
  assert.deepEqual(opened, ["s1", "s1"]);

  // ...but the label fallback must not fire for an unrelated external link.
  assert.equal(invoke("Google", lineText.length + 5), false);
  assert.deepEqual(opened, ["s1", "s1"]);
  assert.equal(prevented, 2);

  // Wikilinks are protected the same way.
  const wikiLine = "- See [[Project]] and [Claude: demo](agent-deck://session/claude/s1)";
  const wikiOpened: string[] = [];
  const wikiHandled = interceptLivePreviewSessionLink(
    {
      target: {
        closest: () => ({ textContent: "Project" }),
        textContent: "Project",
      } as unknown as EventTarget,
      button: 0,
      clientX: 0,
      clientY: 0,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    },
    {
      state: {
        doc: {
          lines: 1,
          lineAt: () => ({ number: 1, from: 0, text: wikiLine }),
        },
      },
      posAtCoords: () => wikiLine.indexOf("Project"),
    },
    (sessionId) => wikiOpened.push(sessionId),
  );
  assert.equal(wikiHandled, false);
  assert.deepEqual(wikiOpened, []);
});
