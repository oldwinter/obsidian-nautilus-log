import assert from "node:assert/strict";
import test from "node:test";

import {
  IncrementalJsonlCursorStore,
  readAllJsonlRecordsIncremental,
  scanJsonlIncremental,
} from "../../../src/agent-deck/collectors/jsonl-cursor.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";

test("IncrementalJsonlCursorStore skips unchanged files, reads only appended bytes, carries partial lines, and resets on truncation", async () => {
  const host = new MemoryHostPort({ homedir: "/home/u" });
  const store = new IncrementalJsonlCursorStore();
  const file = "/home/u/.claude/projects/p1/s1.jsonl";

  host.setFile(
    file,
    [
      JSON.stringify({ sessionId: "s1", role: "user", content: "First question" }),
      JSON.stringify({ sessionId: "s1", role: "assistant", content: "First answer" }),
    ].join("\n") + "\n",
    1_000,
  );

  // 1. Initial scan reads all 2 records
  const r1 = await scanJsonlIncremental(host, file, store);
  assert.equal(r1.changed, true);
  assert.equal(r1.truncated, false);
  assert.equal(r1.records.length, 2);
  assert.ok(r1.bytesRead > 0);

  // 2. Repeat scan with identical mtime & size reads 0 bytes
  const r2 = await scanJsonlIncremental(host, file, store);
  assert.equal(r2.changed, false);
  assert.equal(r2.bytesRead, 0);
  assert.equal(r2.records.length, 0);

  // 3. Partial write (incomplete JSON line) is carried cleanly without error
  const partialLine = JSON.stringify({ sessionId: "s1", role: "user", content: "Second question" });
  const splitPoint = Math.floor(partialLine.length / 2);
  host.appendFile(file, partialLine.slice(0, splitPoint), 2_000);

  const r3 = await scanJsonlIncremental(host, file, store);
  assert.equal(r3.records.length, 0);
  assert.ok((r3.cursor?.carryLine.length ?? 0) > 0);

  // Finish flushing the partial line
  host.appendFile(file, partialLine.slice(splitPoint) + "\n", 3_000);
  const r4 = await scanJsonlIncremental(host, file, store);
  assert.equal(r4.changed, true);
  assert.equal(r4.records.length, 1);
  assert.equal(r4.records[0]!.content, "Second question");
  assert.equal(store.cachedRecordsFor(file).length, 3);

  // 4. File truncation/rotation resets cursor offset to 0 cleanly
  host.setFile(
    file,
    JSON.stringify({ sessionId: "s1-rotated", role: "user", content: "Fresh rotated log" }) + "\n",
    4_000,
  );
  const allAfterTrunc = await readAllJsonlRecordsIncremental(host, file, store);
  assert.equal(allAfterTrunc.length, 1);
  assert.equal(allAfterTrunc[0]!.sessionId, "s1-rotated");
});

test("scanJsonlIncremental detects same-size overwrites with newer mtimeMs and parses complete trailing line without newline", async () => {
  const host = new MemoryHostPort({ homedir: "/home/u" });
  const store = new IncrementalJsonlCursorStore();
  const file = "/home/u/.claude/projects/p1/same-size.jsonl";

  // 1. Complete JSON line without trailing newline is parsed immediately
  const firstPayload = JSON.stringify({ sessionId: "s-eq", role: "user", content: "Prompt AAAA" });
  host.setFile(file, firstPayload, 1_000);
  const r1 = await scanJsonlIncremental(host, file, store);
  assert.equal(r1.records.length, 1);
  assert.equal(r1.records[0]!.content, "Prompt AAAA");

  // 2. Same-byte-length overwrite with newer mtimeMs resets offset and re-reads updated content
  const secondPayload = JSON.stringify({ sessionId: "s-eq", role: "user", content: "Prompt BBBB" });
  assert.equal(secondPayload.length, firstPayload.length);
  host.setFile(file, secondPayload, 2_000);
  const r2 = await scanJsonlIncremental(host, file, store);
  assert.equal(r2.changed, true);
  assert.equal(r2.truncated, true);
  assert.equal(r2.records.length, 1);
  assert.equal(r2.records[0]!.content, "Prompt BBBB");
});
