import assert from "node:assert/strict";
import test from "node:test";
import { MemoryHostPort } from "../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { SQUAD_PRESETS } from "../../src/core/squad-planner.ts";
import { enPlanner } from "../../src/i18n/locales/en/planner.ts";
import { zhCNPlanner } from "../../src/i18n/locales/zh-CN/planner.ts";
import { DEFAULT_V2_SETTINGS } from "../../src/runtime/v2-settings.ts";
import { mountDashboardSurface } from "../../src/ui/dashboard/dashboard-view.ts";
import { mountWorkbenchModalContent } from "../../src/ui/deck/workbench-modal.ts";
import { createSpiralGeometry, innerTrackRadialOffset } from "../../src/ui/planner/geometry.ts";
import { providerVisualMeta } from "../../src/ui/planner/inner-tracks.ts";
import { mountStatusBarPopover } from "../../src/ui/status/status-popover.ts";
import { renderMemoryBaseYaml } from "../../src/workspace/memory-store.ts";

class LiteDomNode {
  readonly tagName: string;
  readonly children: LiteDomNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly ownerDocument: LiteDocument;
  className = "";
  textContent = "";
  type = "";
  value = "";
  title = "";

  constructor(tagName: string, doc: LiteDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
  }

  get classList() {
    const self = this;
    return {
      add(...names: string[]): void {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        self.className = [...set].join(" ");
      },
      remove(...names: string[]): void {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        self.className = [...set].join(" ");
      },
      contains(name: string): boolean {
        return self.className.split(/\s+/).includes(name);
      },
    };
  }

  append(...nodes: Array<LiteDomNode | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this.textContent += node;
      } else {
        this.children.push(node);
      }
    }
  }

  replaceChildren(...nodes: Array<LiteDomNode | string>): void {
    this.children.splice(0);
    this.textContent = "";
    this.append(...nodes);
  }

  remove(): void {}
  setAttribute(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}

  allText(): string {
    return `${this.textContent}${this.children.map((c) => c.allText()).join(" ")}`;
  }

  findAll(predicate: (node: LiteDomNode) => boolean): LiteDomNode[] {
    const out: LiteDomNode[] = [];
    const walk = (n: LiteDomNode): void => {
      for (const c of n.children) {
        if (predicate(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

class LiteDocument {
  createElement(tag: string): LiteDomNode {
    return new LiteDomNode(tag, this);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

test("renderMemoryBaseYaml emits Obsidian Bases note.* property keys for localized column headers", () => {
  const yaml = renderMemoryBaseYaml("记忆");
  assert.match(yaml, /^\s{2}note\.title:/m);
  assert.match(yaml, /^\s{2}note\.type:/m);
  assert.match(yaml, /^\s{2}note\.state:/m);
  assert.match(yaml, /^\s{2}note\.date:/m);
  assert.match(yaml, /^\s{2}note\.project:/m);
});

test("innerTrackRadialOffset preserves center-clock radius clearance in wide and compact Spiral modes", () => {
  const bounds = { startMinutes: 6 * 60, endMinutes: 24 * 60 };
  const wideGeo = createSpiralGeometry(bounds, false);
  const compactGeo = createSpiralGeometry(bounds, true);

  for (const laneCount of [1, 2, 3, 4]) {
    for (let lane = 0; lane < laneCount; lane += 1) {
      const wideInnerRadius = wideGeo.innerRadius + innerTrackRadialOffset(lane, laneCount, wideGeo);
      const compactInnerRadius = compactGeo.innerRadius + innerTrackRadialOffset(lane, laneCount, compactGeo);
      assert.ok(
        wideInnerRadius >= 32,
        `Wide lane ${lane}/${laneCount} inner radius (${wideInnerRadius}) must stay >= 32px from center clock`,
      );
      assert.ok(
        compactInnerRadius >= 22,
        `Compact lane ${lane}/${laneCount} inner radius (${compactInnerRadius}) must stay >= 22px from center clock`,
      );
    }
  }
});

test("providerVisualMeta formats extended provider labels cleanly and planner v2 command titles avoid duplicate prefix", () => {
  assert.equal(providerVisualMeta("grok-bot").label, "Grok Bot");
  assert.equal(providerVisualMeta("deepseek-harness").label, "DeepSeek");
  assert.equal(providerVisualMeta("t3-code").label, "T3 Code");
  assert.equal(providerVisualMeta("orca").label, "Orca");

  for (const [key, value] of Object.entries(enPlanner)) {
    if (key.startsWith("v2.cmd") && typeof value === "string") {
      assert.doesNotMatch(value, /^Spiral Day:/i, `enPlanner[${key}] must not repeat "Spiral Day:" prefix`);
    }
  }
  for (const [key, value] of Object.entries(zhCNPlanner)) {
    if (key.startsWith("v2.cmd") && typeof value === "string") {
      assert.doesNotMatch(value, /^螺旋日程：/, `zhCNPlanner[${key}] must not repeat "螺旋日程：" prefix`);
    }
  }
});

test("StatusBarPopover unifies waiting count with pending journal replies and Dashboard omits Open Page for unassigned workspace", async () => {
  const doc = new LiteDocument();
  const host = new MemoryHostPort({ homedir: "/home/tester" });
  const now = Date.parse("2026-12-01T12:00:00Z");

  // Seed one unassigned Claude session and one project-assigned Claude session
  host.setFile(
    "/home/tester/.claude/projects/adhoc/s-unassigned.jsonl",
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-01T09:00:00Z",
        message: { role: "user", content: "Ad-hoc chat without cwd" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-01T09:15:00Z",
        message: { role: "assistant", model: "claude-sonnet-4-6", content: "Answered." },
      }),
    ].join("\n"),
    Date.parse("2026-12-01T09:15:00Z"),
  );
  host.setFile(
    "/home/tester/.claude/projects/demo/s-assigned.jsonl",
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-01T10:00:00Z",
        cwd: "/home/tester/code/DemoApp",
        message: { role: "user", content: "Build synthetic feature" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-01T10:20:00Z",
        message: { role: "assistant", model: "claude-sonnet-4-6", content: "Built cleanly." },
      }),
    ].join("\n"),
    Date.parse("2026-12-01T10:20:00Z"),
  );

  const rt = new AgentDeckRuntime({
    host,
    getSettings: () => DEFAULT_V2_SETTINGS,
    now: () => now,
  });
  await rt.scanNow();

  const statusItemEl = doc.createElement("div");
  const popoverHostEl = doc.createElement("div");
  const popover = mountStatusBarPopover({
    statusItemEl: statusItemEl as unknown as HTMLElement,
    popoverHostEl: popoverHostEl as unknown as HTMLElement,
    runtime: rt,
    locale: "en",
    getPendingReplyCount: () => 2,
    onOpenDeck: () => undefined,
    onRescan: () => undefined,
    onSelectSession: () => undefined,
  });
  assert.match(statusItemEl.allText(), /2 wait/);
  popover.destroy();

  // Dashboard surface: unassigned workspace row must NOT have Open Page button, assigned row MUST have it
  const dashHost = doc.createElement("div");
  const surface = mountDashboardSurface(dashHost as unknown as HTMLElement, {
    runtime: rt,
    getSettings: () => DEFAULT_V2_SETTINGS,
    locale: "en",
    now: () => now,
    onOpenProjectPage: () => undefined,
  });
  const rows = dashHost.findAll((n) => n.classList.contains("spiral-day-dashboard__project-row"));
  const unassignedRow = rows.find((r) => /unassigned/i.test(r.allText()));
  const assignedRow = rows.find((r) => /DemoApp/.test(r.allText()));
  assert.ok(unassignedRow, "Expected unassigned workspace row");
  assert.ok(assignedRow, "Expected assigned DemoApp row");
  assert.equal(
    unassignedRow.findAll((n) => typeof n.dataset.openProject === "string").length,
    0,
    "Unassigned workspace must NOT render Open Page button",
  );
  assert.equal(
    assignedRow.findAll((n) => n.dataset.openProject === "DemoApp").length,
    1,
    "Assigned project row must render Open Page button",
  );

  surface.destroy();
  rt.dispose();
});

test("P2-2: WorkbenchModal English locale localizes ALL 5 squad presets and ALL role names (including deep-writing outline/draft/polish)", () => {
  const doc = new LiteDocument();
  for (const preset of SQUAD_PRESETS) {
    const host = doc.createElement("div");
    const ctrl = mountWorkbenchModalContent(host as unknown as HTMLElement, {
      initialTargetNotePath: "2026-12-01.md",
      initialPresetId: preset.id,
      readiness: [
        { provider: "claude", installed: true, rateLimited: false },
        { provider: "codex", installed: true, rateLimited: false },
      ],
      locale: "en",
      onDispatchSquad: () => undefined,
    });
    const presetPills = host.findAll((n) => n.classList.contains("spiral-day-workbench-modal__preset-pill"));
    const roleLabels = host.findAll((n) => n.classList.contains("spiral-day-workbench-modal__role-name"));
    assert.equal(presetPills.length, 5);
    assert.equal(roleLabels.length, preset.roles.length);
    for (const pill of presetPills) {
      assert.doesNotMatch(pill.allText(), /[\u4e00-\u9fff]/, `Preset pill must be English: ${pill.allText()}`);
    }
    for (const role of roleLabels) {
      assert.doesNotMatch(
        role.allText(),
        /[\u4e00-\u9fff]/,
        `Role label for preset ${preset.id} must be English: ${role.allText()}`,
      );
    }
    ctrl.destroy();
  }
});
