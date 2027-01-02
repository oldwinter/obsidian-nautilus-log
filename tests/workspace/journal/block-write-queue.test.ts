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

test("BlockWriteQueue isolates rejected operations so queued writes on the same path still execute and pendingPaths drains to 0", async () => {
  const queue = new BlockWriteQueue();
  const executed: string[] = [];

  const first = queue.enqueue("2026-12-01.md", async () => {
    executed.push("first");
    throw new Error("simulated disk failure");
  });
  const second = queue.enqueue("2026-12-01.md", async () => {
    executed.push("second");
    return "ok";
  });

  await assert.rejects(first, /simulated disk failure/);
  assert.equal(await second, "ok");
  assert.deepEqual(executed, ["first", "second"]);
  assert.equal(queue.pendingPaths, 0);

  // Completing op1 while op2 is in-flight must NOT clear the lock before op3 is enqueued.
  const op2Entered = Promise.withResolvers<void>();
  const releaseOp2 = Promise.withResolvers<void>();
  const timeline: string[] = [];
  const op1 = queue.enqueue("2026-12-01.md", async () => {
    timeline.push("op1");
  });
  const op2 = queue.enqueue("2026-12-01.md", async () => {
    timeline.push("op2:start");
    op2Entered.resolve();
    await releaseOp2.promise;
    timeline.push("op2:end");
  });
  await op1;
  await op2Entered.promise;
  assert.equal(queue.pendingPaths, 1, "in-flight op2 must keep the path lock entry alive");
  const op3 = queue.enqueue("/2026-12-01.md", async () => {
    timeline.push("op3");
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(timeline, ["op1", "op2:start"], "op3 must wait until in-flight op2 completes");
  releaseOp2.resolve();
  await Promise.all([op2, op3]);
  assert.deepEqual(timeline, ["op1", "op2:start", "op2:end", "op3"]);
  assert.equal(queue.pendingPaths, 0);
});
