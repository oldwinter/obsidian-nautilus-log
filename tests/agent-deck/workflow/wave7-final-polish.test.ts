import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { AcpDispatcher, buildAgentCliInvocation } from "../../../src/agent-deck/dispatch/acp-dispatcher.ts";
import { neutralizeLeadingDashOption } from "../../../src/agent-deck/dispatch/cli-argv.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { resolveHumanBlockSpan } from "../../../src/core/spiral-v2.ts";
import type { DayCutoffConfig } from "../../../src/core/v2-types.ts";
import { BlockWriteQueue, MemoryJournalTextPort } from "../../../src/workspace/block-write-queue.ts";

test("R2-P2-3: equal HH:MM-HH:MM human ranges resolve to zero length and are skipped", () => {
  const standard: DayCutoffConfig = {
    preset: "standard",
    startHour: 8,
    endHour: 23,
    cutoffHour: 4,
  };
  assert.equal(resolveHumanBlockSpan(10 * 60, 10 * 60, standard), undefined);
  assert.deepEqual(resolveHumanBlockSpan(9 * 60, 9 * 60 + 45, standard), {
    start: 540,
    end: 585,
  });
  // A range that genuinely crosses midnight still rolls forward instead of collapsing.
  assert.deepEqual(resolveHumanBlockSpan(23 * 60 + 30, 30, standard), {
    start: 1410,
    end: 1470,
  });

  const lateCutoff: DayCutoffConfig = {
    preset: "custom",
    startHour: 10,
    endHour: 26,
    cutoffHour: 4,
  };
  assert.deepEqual(resolveHumanBlockSpan(90, 150, lateCutoff), { start: 1530, end: 1590 });
  assert.equal(resolveHumanBlockSpan(600, 600, lateCutoff), undefined);
});

test("Wave 7 R2-P2-3: main mounts the V2 journal on Agent Deck open and before every scan", async () => {
  const main = await readFile("src/main.ts", "utf8");
  assert.match(
    main,
    /this\.registerView\(AGENT_DECK_VIEW_TYPE, \(leaf\) => \{[\s\S]*?void this\.#refreshV2Journal\(\);[\s\S]*?return createAgentDeckView\(leaf\);/,
  );
  assert.match(
    main,
    /async #scanAgentSessionsCommand\(\): Promise<void> \{[\s\S]*?await this\.#refreshV2Journal\(\);[\s\S]*?this\.#agentDeckRuntime\.scanNow\(\)/,
  );
  assert.match(main, /this\.#agentDeckRuntime\?\.refreshSwimlaneTracks\(\)/);
});

test("R2-P2-5: multiline leading-dash prompts are neutralized before argv construction", () => {
  assert.equal(neutralizeLeadingDashOption("--version\nhello"), " --version\nhello");
  assert.equal(neutralizeLeadingDashOption("-v\nhello"), " -v\nhello");
  assert.equal(neutralizeLeadingDashOption("- bullet\n---\nbody"), "- bullet\n---\nbody");

  const version = buildAgentCliInvocation({
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    prompt: "--version\nhello",
    title: "multiline flag",
  });
  assert.deepEqual([...version.args], [
    "-p",
    " --version\nhello",
    "--output-format",
    "stream-json",
    "--permission-mode",
    "plan",
  ]);
  assert.equal([...version.args].includes("--version\nhello"), false);

  const shortFlag = buildAgentCliInvocation({
    provider: "claude",
    permissionMode: "plan",
    destination: "background",
    prompt: "-v\nhello",
    title: "multiline short flag",
  });
  assert.deepEqual([...shortFlag.args].slice(0, 2), ["-p", " -v\nhello"]);
});

test("R2-Obs #2: a stale expectedLineText fails closed before spawnLocal", async () => {
  const dailyPath = "2026-12-02.md";
  const initial = [
    "- TODO Original task ^task-1",
    "  - note",
    "",
  ].join("\n");
  const port = new MemoryJournalTextPort({ [dailyPath]: initial });
  const queue = new BlockWriteQueue();
  const host = new MemoryHostPort();
  const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  host.setSpawnHandler((command, args) => {
    spawnCalls.push({ command, args });
    return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
  });
  const dispatcher = new AcpDispatcher({ host, queue, textPort: port });

  const stale = await dispatcher.dispatch({
    provider: "claude",
    permissionMode: "manual",
    destination: "background",
    prompt: "Do the work",
    title: "Original task",
    sourcePath: dailyPath,
    sourceAnchor: { lineNumber: 0, expectedLineText: "- TODO A shifted line" },
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "guardrail-blocked");
  assert.equal(spawnCalls.length, 0, "no unlinked CLI process may be spawned");
  assert.equal(port.snapshot(dailyPath), initial, "the source note must stay untouched");
  dispatcher.dispose();
});

test("R2-Obs #3: desktop-bridge loads zlib only through the CJS require path", async () => {
  const source = await readFile("src/agent-deck/host/desktop-bridge.ts", "utf8");
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(?:\*|\/\/)/.test(line))
    .join("\n");
  assert.doesNotMatch(code, /import\s*\(\s*["']node:/, "no dynamic ESM node: imports");
  assert.match(source, /requireFn\("node:zlib"\)/);
  assert.match(source, /requireFn\("node:sqlite"\)/);
  assert.match(source, /builtinModules\.includes\("sqlite"\)/);
});
