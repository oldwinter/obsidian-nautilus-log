import assert from "node:assert/strict";
import test from "node:test";

import { MemoryHostPort } from "../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { V2SettingsStore } from "../../src/runtime/v2-settings.ts";
import { mountDashboardSurface } from "../../src/ui/dashboard/dashboard-view.ts";

class FakeDomNode {
  readonly tagName: string;
  readonly children: FakeDomNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  type = "";
  value = "";
  placeholder = "";
  title = "";
  classList = {
    add: () => undefined,
    remove: () => undefined,
    toggle: () => undefined,
  };

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  append(...nodes: (FakeDomNode | string)[]): void {
    for (const n of nodes) {
      if (typeof n !== "string") this.children.push(n);
    }
  }

  replaceChildren(...nodes: FakeDomNode[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  setAttribute(): void {}

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload);
  }

  findAll(predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
    const out: FakeDomNode[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.children) out.push(...child.findAll(predicate));
    return out;
  }
}

class FakeDocument {
  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(tag, this);
  }
}

test("Group 4 P1-12: Dashboard preset pill click clears customStartDate and customEndDate inputs", () => {
  const host = new MemoryHostPort({ homedir: "/Users/dev" });
  const settings = new V2SettingsStore();
  const runtime = new AgentDeckRuntime({ host, getSettings: () => settings.settings });
  const doc = new FakeDocument();
  const root = doc.createElement("div");

  const surface = mountDashboardSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settings.settings,
    now: () => new Date(2026, 3, 12, 16, 0, 0).getTime(),
  });

  const startIn = root.findAll((n) => n.dataset.dateBound === "start")[0]!;
  const endIn = root.findAll((n) => n.dataset.dateBound === "end")[0]!;
  startIn.value = "2026-04-01";
  startIn.dispatch("change");
  endIn.value = "2026-04-05";
  endIn.dispatch("change");

  root.findAll((n) => n.dataset.rangePreset === "7d")[0]!.dispatch("click");

  const startAfter = root.findAll((n) => n.dataset.dateBound === "start")[0]!;
  const endAfter = root.findAll((n) => n.dataset.dateBound === "end")[0]!;
  assert.equal(startAfter.value, "2026-04-06", "Preset pill click must reset start date input to preset range");
  assert.equal(endAfter.value, "2026-04-12", "Preset pill click must reset end date input to preset range");

  surface.destroy();
  runtime.dispose();
  settings.dispose();
});
