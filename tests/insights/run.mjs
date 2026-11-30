import { build } from "esbuild";
import { readdir } from "node:fs/promises";

const directory = "tests/insights";
const entryPoints = (await readdir(directory))
  .filter((file) => file.endsWith(".test.ts"))
  .sort()
  .map((file) => `${directory}/${file}`);

if (entryPoints.length === 0) throw new Error("insights test runner found no tests");

const obsidianStub = {
  name: "insights-obsidian-stub",
  setup(build) {
    build.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "insights-test" }));
    build.onLoad({ filter: /.*/, namespace: "insights-test" }, () => ({
      contents: `
        export class Modal {
          constructor(app) { this.app = app; this.contentEl = {}; }
          open() {}
          close() {}
        }
        export class ItemView {
          constructor(leaf) { this.leaf = leaf; this.contentEl = {}; }
        }
        export class EditorSuggest {
          constructor(app) { this.app = app; }
        }
        export class PluginSettingTab {
          constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = {}; }
          hide() {}
        }
        export class Setting {
          constructor() {}
          setName() { return this; }
          setDesc() { return this; }
          addToggle() { return this; }
          addDropdown() { return this; }
          addText() { return this; }
        }
        export class MarkdownView {}
        export class Notice {}
        export function setIcon() {}
      `,
      loader: "js",
    }));
  },
};

const result = await build({
  absWorkingDir: process.cwd(),
  bundle: true,
  entryPoints,
  format: "esm",
  logLevel: "silent",
  outdir: "focused-insights-tests",
  platform: "node",
  plugins: [obsidianStub],
  target: "node22",
  write: false,
});

for (const output of result.outputFiles) {
  await import(`data:text/javascript;base64,${Buffer.from(output.contents).toString("base64")}`);
}
