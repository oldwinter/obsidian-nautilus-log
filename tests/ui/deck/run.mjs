import { build } from "esbuild";
import { readdir } from "node:fs/promises";

const directory = "tests/ui/deck";
const entryPoints = (await readdir(directory))
  .filter((file) => file.endsWith(".test.ts"))
  .sort()
  .map((file) => `${directory}/${file}`);

if (entryPoints.length === 0) throw new Error("deck test runner found no tests");

const obsidianStub = {
  name: "deck-obsidian-stub",
  setup(build) {
    build.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "deck-test" }));
    build.onLoad({ filter: /.*/, namespace: "deck-test" }, () => ({
      contents: `
        export class ItemView {
          constructor(leaf) {
            this.leaf = leaf;
            this.contentEl = { classList: { add() {}, remove() {} }, replaceChildren() {} };
          }
        }
        export class Modal {}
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
  outdir: "focused-deck-tests",
  platform: "node",
  plugins: [obsidianStub],
  target: "node22",
  write: false,
});

for (const output of result.outputFiles) {
  await import(`data:text/javascript;base64,${Buffer.from(output.contents).toString("base64")}`);
}
