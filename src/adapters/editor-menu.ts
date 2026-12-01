import type { Editor, MarkdownFileInfo, MarkdownView, Menu, Plugin } from "obsidian";

export type ExecutionEditorMenuAction = Readonly<{ readonly kind: "clock-in" | "clock-out" }>;

export interface ExecutionEditorMenuDependencies {
  readonly plugin: Plugin;
  readonly enabled: () => boolean;
  readonly titleFor: (kind: ExecutionEditorMenuAction["kind"]) => string;
  readonly resolveAction: (
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo,
  ) => ExecutionEditorMenuAction | undefined;
  readonly dispatch: (
    action: ExecutionEditorMenuAction,
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo,
  ) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export function registerExecutionEditorMenu(dependencies: ExecutionEditorMenuDependencies): void {
  dependencies.plugin.registerEvent(dependencies.plugin.app.workspace.on(
    "editor-menu",
    (menu: Menu, editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
      if (!dependencies.enabled()) return;
      const action = dependencies.resolveAction(editor, info);
      if (!action) return;
      menu.addItem((item) => item
        .setTitle(dependencies.titleFor(action.kind))
        .setIcon(action.kind === "clock-in" ? "timer" : "square")
        .onClick(() => {
          void Promise.resolve(dependencies.dispatch(action, editor, info)).catch(dependencies.onError);
        }));
    },
  ));
}

export interface V2TaskEditorMenuDependencies {
  readonly plugin: Plugin;
  readonly enabled: () => boolean;
  readonly canActOnTask: (editor: Editor, info: MarkdownView | MarkdownFileInfo) => boolean;
  readonly titleSelectStatus: () => string;
  readonly titleArchiveCompleted: () => string;
  readonly onSelectStatus: (editor: Editor, info: MarkdownView | MarkdownFileInfo) => void | Promise<void>;
  readonly onArchiveCompleted: () => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

/**
 * Wave 3 right-click task entries: switch a task's 7-state status and archive completed
 * AI tasks to the configured archive note. Delegate entries stay in
 * `registerV2DelegateEditorMenu` so both menus remain independently testable.
 */
export function registerV2TaskEditorMenu(dependencies: V2TaskEditorMenuDependencies): void {
  dependencies.plugin.registerEvent(dependencies.plugin.app.workspace.on(
    "editor-menu",
    (menu: Menu, editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
      if (!dependencies.enabled()) return;
      if (!dependencies.canActOnTask(editor, info)) return;
      menu.addItem((item) => item
        .setTitle(dependencies.titleSelectStatus())
        .setIcon("circle-dot")
        .onClick(() => {
          void Promise.resolve(dependencies.onSelectStatus(editor, info)).catch(dependencies.onError);
        }));
      menu.addItem((item) => item
        .setTitle(dependencies.titleArchiveCompleted())
        .setIcon("archive")
        .onClick(() => {
          void Promise.resolve(dependencies.onArchiveCompleted()).catch(dependencies.onError);
        }));
    },
  ));
}

export interface V2DelegateEditorMenuDependencies {
  readonly plugin: Plugin;
  readonly enabled: () => boolean;
  readonly canDelegateLine: (editor: Editor, info: MarkdownView | MarkdownFileInfo) => boolean;
  readonly titleDelegateDefault: () => string;
  readonly titleDelegateChooseModel: () => string;
  readonly onDelegateDefault: (editor: Editor, info: MarkdownView | MarkdownFileInfo) => void | Promise<void>;
  readonly onDelegateChooseModel: (editor: Editor, info: MarkdownView | MarkdownFileInfo) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export function registerV2DelegateEditorMenu(dependencies: V2DelegateEditorMenuDependencies): void {
  dependencies.plugin.registerEvent(dependencies.plugin.app.workspace.on(
    "editor-menu",
    (menu: Menu, editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
      if (!dependencies.enabled()) return;
      if (!dependencies.canDelegateLine(editor, info)) return;
      menu.addItem((item) => item
        .setTitle(dependencies.titleDelegateDefault())
        .setIcon("send")
        .onClick(() => {
          void Promise.resolve(dependencies.onDelegateDefault(editor, info)).catch(dependencies.onError);
        }));
      menu.addItem((item) => item
        .setTitle(dependencies.titleDelegateChooseModel())
        .setIcon("sliders")
        .onClick(() => {
          void Promise.resolve(dependencies.onDelegateChooseModel(editor, info)).catch(dependencies.onError);
        }));
    },
  ));
}
