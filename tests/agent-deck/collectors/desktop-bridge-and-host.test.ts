import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import { createDesktopHostPort } from "../../../src/agent-deck/host/desktop-bridge.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { createMobileNoopHostPort } from "../../../src/agent-deck/host/mobile-noop-host.ts";

test("MemoryHostPort supports virtual FS, readSlice offsets/truncation, SQLite mocks, and process mocks", async () => {
  const host = new MemoryHostPort({
    homedir: "/Users/dev",
    env: { HERMES_HOME: "/Users/dev/custom-hermes" },
  });
  assert.equal(host.isDesktop, true);
  assert.equal(host.homedir(), "/Users/dev");
  assert.equal(host.getEnv("HERMES_HOME"), "/Users/dev/custom-hermes");

  assert.equal(await host.writeTextAtomic("/Users/dev/logs/a.jsonl", "line1\n"), true);
  assert.equal(await host.pathExists("/Users/dev/logs/a.jsonl"), true);

  const firstSlice = await host.readSlice("/Users/dev/logs/a.jsonl", 0);
  assert.ok(firstSlice);
  assert.equal(firstSlice.text, "line1\n");
  assert.equal(firstSlice.truncated, false);

  host.appendFile("/Users/dev/logs/a.jsonl", "line2\n");
  const secondSlice = await host.readSlice("/Users/dev/logs/a.jsonl", firstSlice.nextOffsetBytes);
  assert.ok(secondSlice);
  assert.equal(secondSlice.text, "line2\n");

  // Truncated offset resets cleanly
  const trunc = await host.readSlice("/Users/dev/logs/a.jsonl", 999);
  assert.ok(trunc);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.text, "line1\nline2\n");

  host.registerSqlite("/Users/dev/test.db", () => [{ id: "s1", title: "SQLite Session" }]);
  const sqlRes = await host.querySqliteReadOnly("/Users/dev/test.db", "SELECT * FROM sessions");
  assert.equal(sqlRes.ok, true);
  assert.equal(sqlRes.rows.length, 1);

  host.setSpawnHandler((cmd, args) => ({
    ok: true,
    exitCode: 0,
    stdout: `${cmd}:${args.join(",")}`,
    stderr: "",
    timedOut: false,
  }));
  const spawnRes = await host.spawnLocal("kiro", ["--version"]);
  assert.equal(spawnRes.ok, true);
  assert.equal(spawnRes.stdout, "kiro:--version");

  assert.equal(await host.openExternalPath("/Users/dev/repo"), true);
  assert.deepEqual(host.openedPaths, ["/Users/dev/repo"]);
});

test("MobileNoopHostPort degrades cleanly without throwing", async () => {
  const mobile = createMobileNoopHostPort();
  assert.equal(mobile.isDesktop, false);
  assert.equal(mobile.platform, "mobile");
  assert.equal(await mobile.pathExists("/anything"), false);
  assert.equal(await mobile.readText("/anything"), undefined);
  assert.equal(await mobile.writeTextAtomic("/anything", "x"), false);
  assert.deepEqual(await mobile.listFilesRecursive("/anything"), []);
  const sql = await mobile.querySqliteReadOnly("/a.db", "SELECT 1");
  assert.equal(sql.ok, false);
  const spawned = await mobile.spawnLocal("echo", ["hi"]);
  assert.equal(spawned.ok, false);
  assert.equal(await mobile.openExternalPath("/anything"), false);
});

test("DesktopHostPort executes atomic writes, byte-sliced reads, recursive walks, and local process spawns", async () => {
  const host = createDesktopHostPort();
  assert.equal(host.isDesktop, true);
  assert.ok(host.homedir().length > 0);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "spiral-day-bridge-"));
  try {
    const file = host.joinPath(tmpDir, "nested", "events.jsonl");
    assert.equal(await host.writeTextAtomic(file, "alpha\nbeta\n"), true);
    assert.equal(await host.readText(file), "alpha\nbeta\n");

    const slice = await host.readSlice(file, 6);
    assert.ok(slice);
    assert.equal(slice.text, "beta\n");
    assert.equal(slice.truncated, false);

    const truncSlice = await host.readSlice(file, 999);
    assert.ok(truncSlice);
    assert.equal(truncSlice.truncated, true);
    assert.equal(truncSlice.text, "alpha\nbeta\n");

    const listed = await host.listFilesRecursive(tmpDir, { extensions: [".jsonl"] });
    assert.deepEqual(listed, [file]);

    const missingSql = await host.querySqliteReadOnly(host.joinPath(tmpDir, "nope.db"), "SELECT 1");
    assert.equal(missingSql.ok, false);
    if (!missingSql.ok) assert.equal(missingSql.reason, "file-missing");

    const proc = await host.spawnLocal(process.execPath, ["-e", "process.stdout.write('bridge-ok')"]);
    assert.equal(proc.ok, true);
    assert.equal(proc.stdout, "bridge-ok");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 5 QA-P2-2: node:sqlite is loaded through CJS require gated on builtinModules", async () => {
  const source = await readFile("src/agent-deck/host/desktop-bridge.ts", "utf8");
  assert.doesNotMatch(source, /import\(\s*["']node:sqlite["']\s*\)/);
  assert.match(source, /builtinModules\.includes\(["']sqlite["']\)/);
  assert.match(source, /requireFn\(["']node:sqlite["']\)/);

  if (!builtinModules.includes("sqlite") && !builtinModules.includes("node:sqlite")) return;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "spiral-day-sqlite-"));
  try {
    const dbPath = path.join(tmpDir, "opencode.db");
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT); INSERT INTO session VALUES ('s1', 'demo');");
    db.close();
    const host = createDesktopHostPort();
    const result = await host.querySqliteReadOnly(dbPath, "SELECT id, title FROM session");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.rows.length, 1);
      assert.equal(result.rows[0]!.title, "demo");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
