import { build } from "esbuild";
import { readdir } from "node:fs/promises";

const directory = "tests/editor";
const entryPoints = (await readdir(directory))
  .filter((file) => file.endsWith(".test.ts"))
  .sort()
  .map((file) => `${directory}/${file}`);

if (entryPoints.length === 0) throw new Error("editor test runner found no tests");

const obsidianStub = {
  name: "editor-obsidian-stub",
  setup(build) {
    build.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "editor-test" }));
    build.onLoad({ filter: /.*/, namespace: "editor-test" }, () => ({
      contents: `
        export class EditorSuggest {
          constructor(app) { this.app = app; }
        }
        export class Modal {
          constructor(app) { this.app = app; this.contentEl = {}; }
          open() {}
          close() {}
        }
        export class ItemView {
          constructor(leaf) { this.leaf = leaf; this.contentEl = {}; }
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
  outdir: "focused-editor-tests",
  platform: "node",
  plugins: [obsidianStub],
  target: "node22",
  write: false,
});

for (const output of result.outputFiles) {
  await import(`data:text/javascript;base64,${Buffer.from(output.contents).toString("base64")}`);
}
