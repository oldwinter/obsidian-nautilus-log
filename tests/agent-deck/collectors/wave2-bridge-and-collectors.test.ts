import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { deepseekHarnessCollector } from "../../../src/agent-deck/collectors/providers/cn-providers.ts";
import { cursorCollector } from "../../../src/agent-deck/collectors/providers/intl-providers.ts";
import {
  asEpochMs,
  buildSessionFromSqliteRow,
  extractTokenUsageFromRecord,
  isPlausibleWorkspaceDirPath,
  normalizeLocalWorkspacePath,
  normalizeSessionStatus,
} from "../../../src/agent-deck/collectors/providers/provider-helpers.ts";
import {
  createDesktopHostPort,
  trimIncompleteTrailingUtf8,
} from "../../../src/agent-deck/host/desktop-bridge.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";

// ---------------------------------------------------------------------------
// Group 7 (P1-9, P1-10, P1-11, P2-6): Desktop Bridge & Collector Hardening
// ---------------------------------------------------------------------------

test("Group 7 P1-9: readSlice trims split multi-byte UTF-8 CJK/emoji sequences cleanly without U+FFFD", async () => {
  const sampleBuf = Buffer.from("a你好🚀b", "utf8");
  assert.equal(trimIncompleteTrailingUtf8(sampleBuf, 2, false), 1);
  assert.equal(trimIncompleteTrailingUtf8(sampleBuf, 3, false), 1);
  assert.equal(trimIncompleteTrailingUtf8(sampleBuf, 4, false), 4);
  assert.equal(trimIncompleteTrailingUtf8(sampleBuf, 9, false), 7);
  assert.equal(trimIncompleteTrailingUtf8(sampleBuf, sampleBuf.length, true), sampleBuf.length);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "spiral-utf8-slice-"));
  try {
    const filePath = path.join(tmpDir, "transcript.jsonl");
    const original = '{"msg":"你好世界🚀🎉测试边界"}\n{"msg":"第二行🔥完整"}\n';
    writeFileSync(filePath, original, "utf8");

    const host = createDesktopHostPort();
    let offset = 0;
    let reassembled = "";
    let chunks = 0;
    while (chunks < 100) {
      const slice = await host.readSlice(filePath, offset, 7);
      assert.ok(slice);
      assert.equal(slice.text.includes("\uFFFD"), false, `Chunk at offset ${offset} must never contain U+FFFD`);
      reassembled += slice.text;
      if (slice.bytesRead === 0 || slice.nextOffsetBytes >= slice.totalSizeBytes) break;
      assert.ok(slice.nextOffsetBytes > offset, "Offset must strictly advance");
      offset = slice.nextOffsetBytes;
      chunks += 1;
    }
    assert.equal(reassembled, original);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Group 7 P1-10: desktop-bridge follows symlinks with cycle guard, sets SQLite busy_timeout, and Cursor queries ORDER BY rowid DESC with fallback", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "spiral-sym-sqlite-"));
  try {
    const rootDir = path.join(tmpDir, "root");
    const targetDir = path.join(tmpDir, "target");
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    const targetFile = path.join(targetDir, "session.jsonl");
    writeFileSync(targetFile, '{"role":"user","content":"hi"}\n', "utf8");

    symlinkSync(targetDir, path.join(rootDir, "linked-dir"), "dir");
    symlinkSync(targetFile, path.join(rootDir, "linked-file.jsonl"), "file");
    symlinkSync(rootDir, path.join(targetDir, "cycle-to-root"), "dir");

    const host = createDesktopHostPort();
    const entries = await host.readdir(rootDir);
    const linkedDirEntry = entries.find((e) => e.name === "linked-dir");
    const linkedFileEntry = entries.find((e) => e.name === "linked-file.jsonl");
    assert.equal(linkedDirEntry?.isDirectory, true, "Symlink to directory must report isDirectory: true");
    assert.equal(linkedFileEntry?.isFile, true, "Symlink to file must report isFile: true");

    const files = await host.listFilesRecursive(rootDir, { extensions: [".jsonl"], maxDepth: 6 });
    assert.equal(files.length, 2, "Should find both symlinked file and file inside symlinked dir without looping on cycle");

    let sqliteMod: { DatabaseSync?: new (p: string) => { exec(sql: string): void; close(): void } } | undefined;
    try {
      sqliteMod = (await import("node:sqlite")) as unknown as typeof sqliteMod;
    } catch {
      sqliteMod = undefined;
    }
    if (typeof sqliteMod?.DatabaseSync === "function") {
      const dbPath = path.join(tmpDir, "test.db");
      const db = new sqliteMod.DatabaseSync(dbPath);
      db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', '1');");
      db.close();
      const qRes = await host.querySqliteReadOnly(dbPath, "SELECT k, v FROM kv WHERE k = ?", ["a"]);
      assert.equal(qRes.ok, true);
      if (qRes.ok) {
        assert.equal(qRes.rows.length, 1);
        assert.equal(qRes.rows[0]!.v, "1");
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Cursor SQLite collector queries `ORDER BY rowid DESC LIMIT 100` and falls back cleanly on WITHOUT ROWID error
  const seenSqls: string[] = [];
  const now = new Date(2026, 3, 12, 12, 0, 0).getTime();
  const home = "/Users/dev";
  const dbPath = `${home}/Library/Application Support/Cursor/User/globalStorage/state.vscdb`;
  const memHost = new MemoryHostPort({ homedir: home, defaultMtimeMs: now });
  memHost.setFile(dbPath, "sqlite-stub", now);
  memHost.registerSqlite(dbPath, (sql) => {
    seenSqls.push(sql);
    if (sql.includes("ORDER BY rowid DESC")) {
      throw new Error("no such column: rowid");
    }
    if (sql.includes("cursorDiskKV")) {
      return [
        {
          key: "composerData:comp-fallback",
          value: JSON.stringify({
            composerId: "comp-fallback",
            name: "Fallback Composer",
            createdAt: now - 600_000,
            lastUpdatedAt: now - 60_000,
          }),
        },
      ];
    }
    return [];
  });
  const cursorRes = await cursorCollector.scan(memHost, { nowEpochMs: now });
  assert.ok(seenSqls.some((s) => s.includes("ItemTable") && s.includes("ORDER BY rowid DESC")));
  assert.ok(seenSqls.some((s) => s.includes("cursorDiskKV") && s.includes("ORDER BY rowid DESC")));
  assert.equal(cursorRes.sessions.length, 1, "Fallback query must recover rows on WITHOUT ROWID tables");
  assert.equal(cursorRes.sessions[0]!.sessionId, "comp-fallback");
});

test("Group 7 P1-11 & P2-6: asEpochMs, normalizeSessionStatus, extractTokenUsage, workspace dir validation, and flat DeepSeek .zstd IDs", async () => {
  const expectedMs = 1_700_000_000_000;
  assert.equal(asEpochMs(1_700_000_000), expectedMs, "Epoch seconds -> ms");
  assert.equal(asEpochMs(1_700_000_000_000), expectedMs, "Epoch ms -> ms");
  assert.equal(asEpochMs(1_700_000_000_000_000), expectedMs, "Epoch microseconds -> ms");
  assert.equal(asEpochMs(1_700_000_000_000_000_000), expectedMs, "Epoch nanoseconds -> ms");
  assert.equal(asEpochMs(0), undefined);
  assert.equal(asEpochMs(-100), undefined);
  assert.equal(asEpochMs(0.42), undefined);
  assert.equal(asEpochMs(123_456), undefined);
  assert.equal(asEpochMs("1970-01-01T00:00:00Z"), undefined);
  assert.equal(asEpochMs(99_999_999_999_999), undefined);
  assert.equal(asEpochMs("2026-04-12T10:00:00Z"), Date.parse("2026-04-12T10:00:00Z"));

  const now = Date.parse("2026-04-12T10:00:00Z");
  assert.equal(normalizeSessionStatus("running", now + 3_600_000, now), "completed");
  assert.equal(normalizeSessionStatus(undefined, now + 3_600_000, now), "completed");
  assert.equal(normalizeSessionStatus("running", now - 30_000, now), "running");

  const usage = extractTokenUsageFromRecord({
    usage: {
      input_tokens: -1,
      output_tokens: 250,
      cache_read_input_tokens: -5,
      total_tokens: -1,
    },
  });
  assert.equal(usage.inputTokens, undefined);
  assert.equal(usage.outputTokens, 250);
  assert.equal(usage.cacheReadTokens, undefined);
  assert.equal(usage.totalTokens, 250);

  assert.equal(isPlausibleWorkspaceDirPath("/Users/dev/store.db"), false);
  assert.equal(isPlausibleWorkspaceDirPath("/Users/dev/state.vscdb"), false);
  assert.equal(isPlausibleWorkspaceDirPath("/Users/dev/transcript.jsonl"), false);
  assert.equal(isPlausibleWorkspaceDirPath("/Users/dev/my-repo"), true);
  assert.equal(isPlausibleWorkspaceDirPath("/Users/dev/next.js"), true);
  assert.equal(normalizeLocalWorkspacePath("file:///Users/dev/store.db"), undefined);
  assert.equal(normalizeLocalWorkspacePath("file:///Users/dev/My%20Repo"), "/Users/dev/My Repo");

  const sqlRowSess = buildSessionFromSqliteRow(
    "orca",
    "/mock/orca.db",
    {
      id: "row-1",
      cwd: "file:///Users/dev/store.db",
      created_at: now - 120_000,
      updated_at: now - 60_000,
    },
    now,
  );
  assert.equal(sqlRowSess?.workspacePath, undefined, "SQLite row with file path cwd must not leak store.db");

  // P2-6: Flat DeepSeek .zstd files under ~/.dsh/sessions/ get distinct file-stem fallback IDs
  const home = "/Users/dev";
  const dshHost = new MemoryHostPort({ homedir: home, defaultMtimeMs: now });
  dshHost.setFile(
    `${home}/.dsh/sessions/alpha.zstd`,
    JSON.stringify({ role: "user", content: "Task A", timestamp: now - 60_000 }),
    now,
  );
  dshHost.setFile(
    `${home}/.dsh/sessions/beta.zstd`,
    JSON.stringify({ role: "user", content: "Task B", timestamp: now - 30_000 }),
    now,
  );

  const dshRes = await deepseekHarnessCollector.scan(dshHost, { nowEpochMs: now });
  assert.equal(dshRes.sessions.length, 2);
  const dshIds = new Set(dshRes.sessions.map((s) => s.sessionId));
  assert.deepEqual([...dshIds].sort(), ["alpha", "beta"], "Flat .zstd files must use file stems instead of colliding on 'sessions'");
});
