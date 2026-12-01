import assert from "node:assert/strict";
import test from "node:test";

import {
  BlockWriteQueue,
  computeContentHash,
  locateAnchoredLine,
  MemoryJournalTextPort,
} from "../../../src/workspace/block-write-queue.ts";

test("locateAnchoredLine relocates shifted lines by ^block-id and fails closed on duplicates or drift", () => {
  const doc = [
    "- TODO First line",
    "- TODO Inserted line",
    "- TODO Target task ^blk-7",
    "```md",
    "- TODO Fenced duplicate ^blk-7",
    "```",
  ].join("\n");

  const relocated = locateAnchoredLine(doc, { blockId: "blk-7", lineNumber: 1 });
  assert.deepEqual(relocated, { ok: true, lineNumber: 2, relocated: true });

  const missing = locateAnchoredLine(doc, { blockId: "blk-missing", lineNumber: 2 });
  assert.deepEqual(missing, { ok: false, code: "anchor-missing" });

  const dupDoc = "- TODO A ^dup\n- TODO B ^dup";
  assert.deepEqual(locateAnchoredLine(dupDoc, { blockId: "dup" }), {
    ok: false,
    code: "duplicate-block-id",
  });

  const drifted = locateAnchoredLine(doc, {
    lineNumber: 0,
    expectedLineText: "- TODO Something else",
  });
  assert.deepEqual(drifted, { ok: false, code: "source-changed" });
});

test("BlockWriteQueue serializes concurrent mutations FIFO per file and cleans up queue state", async () => {
  const port = new MemoryJournalTextPort({ "2026-12-01.md": "0" });
  const queue = new BlockWriteQueue();
  const order: number[] = [];

  const p1 = queue.mutate(port, "2026-12-01.md", (current) => {
    order.push(1);
    return { ok: true, changed: true, markdown: `${current}->1` };
  });
  const p2 = queue.mutate(port, "2026-12-01.md", (current) => {
    order.push(2);
    return { ok: true, changed: true, markdown: `${current}->2` };
  });
  const p3 = queue.mutate(port, "2026-12-01.md", (current) => {
    order.push(3);
    return { ok: true, changed: true, markdown: `${current}->3` };
  });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(port.snapshot("2026-12-01.md"), "0->1->2->3");
  assert.equal(queue.pendingPaths, 0);

  // Optimistic hash mismatch fails closed without writing
  const staleHash = computeContentHash("stale");
  const conflict = await queue.mutate(
    port,
    "2026-12-01.md",
    (current) => ({ ok: true, changed: true, markdown: `${current}->4` }),
    { expectedHash: staleHash },
  );
  assert.deepEqual(conflict, { ok: false, code: "source-changed" });
  assert.equal(port.snapshot("2026-12-01.md"), "0->1->2->3");
});
