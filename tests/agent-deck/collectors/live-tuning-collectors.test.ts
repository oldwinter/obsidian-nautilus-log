import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import {
  antigravityCollector,
  claudeCollector,
  codexCollector,
  cursorCollector,
} from "../../../src/agent-deck/collectors/providers/intl-providers.ts";
import {
  deepseekHarnessCollector,
  orcaCollector,
} from "../../../src/agent-deck/collectors/providers/cn-providers.ts";
import {
  grokBotCollector,
  hermesCollector,
  opencodeCollector,
} from "../../../src/agent-deck/collectors/providers/oss-providers.ts";
import {
  augmentPosixPath,
  createDesktopHostPort,
  formatSpawnErrorMessage,
} from "../../../src/agent-deck/host/desktop-bridge.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { deduplicateCollectedSessions } from "../../../src/core/dedup.ts";
import { extractSessionIntervals } from "../../../src/core/metrics.ts";
import { DEFAULT_V2_SETTINGS } from "../../../src/runtime/v2-settings.ts";

test("Antigravity CLI collector parses USER_INPUT/PLANNER_RESPONSE transcripts and conversation_summaries.db", async () => {
  const host = new MemoryHostPort({ homedir: "/home/tester", platform: "darwin" });
  const convId = "11111111-2222-3333-4444-555555555555";
  const now = Date.parse("2026-12-01T12:00:00Z");
  const summaryDb = "/home/tester/.gemini/antigravity-cli/conversation_summaries.db";
  const transcriptPath = `/home/tester/.gemini/antigravity-cli/brain/${convId}/.system_generated/logs/transcript.jsonl`;

  host.setFile(summaryDb, "sqlite-placeholder", now - 10_000);
  host.registerSqlite(summaryDb, () => [
    {
      conversation_id: convId,
      title: "Synthetic CLI Refactor",
      status: "CASCADE_RUN_STATUS_IDLE",
      workspace_uris: JSON.stringify(["file:///home/tester/code/demo%20app"]),
      parent_conversation_id: null,
      created_time: "2026-12-01T09:00:00Z",
      last_modified_time: "2026-12-01T10:15:00Z",
    },
  ]);

  // Multi-burst transcript across a 4-day idle gap to verify burst-clustered activeMinutes & intervals
  const lines = [
    JSON.stringify({
      type: "USER_INPUT",
      timestamp: "2026-11-27T09:00:00Z",
      content: "Initial synthetic architecture prompt",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      timestamp: "2026-11-27T09:10:00Z",
      model: "gemini-3-pro",
      content: "Mapped initial modules",
      input_tokens: 1000,
      output_tokens: 400,
      cache_read_tokens: 200,
      tool_calls: [{ name: "read_file", args: { path: "src/index.ts" } }],
    }),
    JSON.stringify({
      type: "USER_INPUT",
      timestamp: "2026-12-01T10:00:00Z",
      content: "Follow-up synthetic cleanup prompt",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      timestamp: "2026-12-01T10:15:00Z",
      model: "gemini-3-pro",
      content: "Finished cleanup pass",
      input_tokens: 2000,
      output_tokens: 600,
      cache_read_tokens: 500,
    }),
  ].join("\n");
  host.setFile(transcriptPath, lines, Date.parse("2026-12-01T10:15:00Z"));

  assert.equal(await antigravityCollector.detect(host), true);
  const res = await antigravityCollector.scan(host, {
    nowEpochMs: now,
    sinceEpochMs: Date.parse("2026-12-01T00:00:00Z"),
  });

  assert.equal(res.sessions.length, 1);
  const s = res.sessions[0]!;
  assert.equal(s.title, "Synthetic CLI Refactor");
  assert.equal(s.workspacePath, "/home/tester/code/demo app");
  assert.equal(s.projectName, "demo app");
  assert.equal(s.model, "gemini-3-pro");
  assert.equal(s.rounds.length, 2);
  assert.equal(s.toolCalls.length, 1);
  assert.equal(s.usage.inputTokens, 3000);
  assert.equal(s.usage.outputTokens, 1000);
  assert.equal(s.usage.cacheReadTokens, 700);
  assert.equal(s.usage.totalTokens, 4700);
  assert.equal(s.intervals?.length, 2);
  assert.equal(s.activeMinutes, 25, "4-day idle gap must NOT inflate activeMinutes");
});

test("Codex turn_context/token_usage_record and Claude wire-debug record filtering parse cleanly", async () => {
  const host = new MemoryHostPort({ homedir: "/home/tester", platform: "darwin" });
  const now = Date.parse("2026-12-01T12:00:00Z");

  // Codex with developer prompt, turn_context, and token_usage_record
  host.setFile(
    "/home/tester/.codex/sessions/2026/12/01/rollout-demo.jsonl",
    [
      JSON.stringify({
        type: "turn_context",
        timestamp: "2026-12-01T09:00:00Z",
        payload: { model: "gpt-5.4-codex", cwd: "/home/tester/code/sample-repo" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-01T09:00:05Z",
        payload: { role: "developer", content: [{ type: "input_text", text: "System instructions" }] },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-01T09:01:00Z",
        payload: { role: "user", content: [{ type: "input_text", text: "Implement synthetic parser" }] },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-01T09:11:00Z",
        payload: { role: "assistant", content: [{ type: "output_text", text: "Implemented parser cleanly." }] },
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-12-01T09:11:05Z",
        payload: {
          turn_token_usage: {
            input_tokens: 1200,
            cached_input_tokens: 300,
            output_tokens: 450,
            total_tokens: 1950,
          },
        },
      }),
    ].join("\n"),
    Date.parse("2026-12-01T09:11:05Z"),
  );

  const codexRes = await codexCollector.scan(host, {
    nowEpochMs: now,
    sinceEpochMs: Date.parse("2026-12-01T00:00:00Z"),
  });
  assert.equal(codexRes.sessions.length, 1);
  assert.equal(codexRes.sessions[0]?.model, "gpt-5.4-codex");
  assert.equal(codexRes.sessions[0]?.projectName, "sample-repo");
  assert.equal(codexRes.sessions[0]?.title, "Implement synthetic parser");
  assert.equal(codexRes.sessions[0]?.usage.totalTokens, 1950);

  // Claude with non-conversational API debug records filtered out
  host.setFile(
    "/home/tester/.claude/projects/-home-tester-code-sample-repo/sess-c1.jsonl",
    [
      JSON.stringify({ type: "api-request-shape", timestamp: "2026-12-01T10:00:00Z", body: "debug" }),
      JSON.stringify({ type: "atis-latch", timestamp: "2026-12-01T10:00:01Z", flag: true }),
      JSON.stringify({ type: "queue-operation", timestamp: "2026-12-01T10:00:02Z", op: "enqueue" }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-01T10:01:00Z",
        cwd: "/home/tester/code/sample-repo",
        message: { role: "user", content: "Fix synthetic cache bug" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-01T10:06:00Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: "Patched cache invalidation.",
          usage: { input_tokens: 800, output_tokens: 200 },
        },
      }),
    ].join("\n"),
    Date.parse("2026-12-01T10:06:00Z"),
  );

  const claudeRes = await claudeCollector.scan(host, {
    nowEpochMs: now,
    sinceEpochMs: Date.parse("2026-12-01T00:00:00Z"),
  });
  assert.equal(claudeRes.sessions.length, 1);
  assert.equal(claudeRes.sessions[0]?.title, "Fix synthetic cache bug");
  assert.equal(claudeRes.sessions[0]?.rounds.length, 1);
});

test("OpenCode session_v2, Hermes state.db (ignoring root config JSON), Grok Bot .blob, and Cursor MCP exclusion work cleanly", async () => {
  const host = new MemoryHostPort({ homedir: "/home/tester", platform: "darwin" });
  const now = Date.parse("2026-12-01T12:00:00Z");

  // OpenCode session_v2
  const ocDb = "/home/tester/.local/share/opencode/opencode.db";
  host.setFile(ocDb, "sqlite-placeholder", now - 10_000);
  host.registerSqlite(ocDb, (sql) =>
    sql.includes("session_v2")
      ? [
          {
            session_id: "oc-v2-1",
            title: "Synthetic OpenCode V2 Session",
            cwd: "/home/tester/code/oc-app",
            model: "gpt-5.3",
            started_at: Date.parse("2026-12-01T08:00:00Z"),
            updated_at: Date.parse("2026-12-01T08:15:00Z"),
            input_tokens: 1500,
            output_tokens: 500,
            cache_read_tokens: 250,
            cache_write_tokens: 50,
            status: "completed",
          },
        ]
      : [],
  );
  const ocRes = await opencodeCollector.scan(host, { nowEpochMs: now });
  assert.equal(ocRes.sessions.length, 1);
  assert.equal(ocRes.sessions[0]?.title, "Synthetic OpenCode V2 Session");
  assert.equal(ocRes.sessions[0]?.projectName, "oc-app");
  assert.equal(ocRes.sessions[0]?.usage.totalTokens, 2300);

  // Hermes state.db + root config JSON files that must NEVER be counted as sessions
  const hermesDb = "/home/tester/.hermes/state.db";
  host.setFile(hermesDb, "sqlite-placeholder", now - 10_000);
  host.setFile("/home/tester/.hermes/auth.json", JSON.stringify({ token: "redacted" }), now - 5_000);
  host.setFile("/home/tester/.hermes/install-stamp.json", JSON.stringify({ version: "1.0" }), now - 5_000);
  host.setFile("/home/tester/.hermes/plugin-catalog.json", JSON.stringify({ plugins: [] }), now - 5_000);
  host.registerSqlite(hermesDb, () => [
    {
      session_id: "hermes-1",
      title: "Synthetic Hermes Run",
      model: "hermes-4",
      started_at: Math.floor(Date.parse("2026-12-01T09:00:00Z") / 1000),
      updated_at: Math.floor(Date.parse("2026-12-01T09:12:00Z") / 1000),
      input_tokens: 900,
      output_tokens: 300,
      cache_read_tokens: 100,
      cache_write_tokens: 0,
      status: "completed",
    },
  ]);
  const hermesRes = await hermesCollector.scan(host, { nowEpochMs: now });
  assert.equal(hermesRes.sessions.length, 1);
  assert.equal(hermesRes.sessions[0]?.title, "Synthetic Hermes Run");
  assert.equal(hermesRes.sessions[0]?.activeMinutes, 12);

  // Grok Bot .blob conversation rows
  host.setFile(
    "/home/tester/Library/Application Support/Grok Bot/sand-client-persistence/conversations.blob",
    JSON.stringify({
      schemaVersion: 1,
      value: {
        rows: [
          {
            id: "gb-1",
            title: "Synthetic Grok Chat",
            path: "/home/tester/code/grok-demo",
            createdAt: Date.parse("2026-12-01T10:00:00Z"),
            updatedAt: Date.parse("2026-12-01T10:20:00Z"),
          },
        ],
      },
    }),
    Date.parse("2026-12-01T10:20:00Z"),
  );
  const gbRes = await grokBotCollector.scan(host, { nowEpochMs: now });
  assert.equal(gbRes.sessions.length, 1);
  assert.equal(gbRes.sessions[0]?.title, "Synthetic Grok Chat");
  assert.equal(gbRes.sessions[0]?.projectName, "grok-demo");

  // Cursor excludes mcps/, canvases/, terminals/ while keeping agent-transcripts/
  host.setFile(
    "/home/tester/.cursor/projects/demo/mcps/tool-schema.json",
    JSON.stringify({ name: "fake-tool", description: "not a session" }),
    now - 5_000,
  );
  host.setFile(
    "/home/tester/.cursor/projects/demo/canvases/c1.json",
    JSON.stringify({ nodes: [] }),
    now - 5_000,
  );
  host.setFile(
    "/home/tester/.cursor/projects/demo/agent-transcripts/real-1.jsonl",
    [
      JSON.stringify({ role: "user", message: { content: "Synthetic Cursor Task" } }),
      JSON.stringify({ role: "assistant", message: { content: "Done cleanly." } }),
    ].join("\n"),
    now - 5_000,
  );
  const cursorRes = await cursorCollector.scan(host, { nowEpochMs: now });
  assert.equal(cursorRes.sessions.length, 1);
  assert.equal(cursorRes.sessions[0]?.title, "Synthetic Cursor Task");
});

test("DeepSeek Harness .zstd v4 sessions and Orca providerHandleChain.handle.nativeId dedup work end-to-end", async () => {
  // 1. Verify DesktopHostPort.readZstdText decompresses real zstd frames cleanly
  const tmpDir = mkdtempSync(path.join(tmpdir(), "spiral-zstd-test-"));
  try {
    const zstdPath = path.join(tmpDir, "session.v4.jsonl.zstd");
    const v4Payload = [
      JSON.stringify({ type: "session", timestamp: "2026-12-01T09:00:00Z", cwd: "/home/tester/code/dsh-demo" }),
      JSON.stringify({ type: "session/title", timestamp: "2026-12-01T09:00:05Z", title: "Synthetic DSH Zstd Run" }),
      JSON.stringify({ type: "request/context", timestamp: "2026-12-01T09:00:10Z", model: "deepseek-reasoner" }),
      JSON.stringify({ type: "user/message", timestamp: "2026-12-01T09:01:00Z", content: "Optimize query plan" }),
      JSON.stringify({
        type: "assistant/message",
        timestamp: "2026-12-01T09:09:00Z",
        content: "Added covering index.",
        usage: { input_tokens: 1400, output_tokens: 600 },
      }),
    ].join("\n");
    writeFileSync(zstdPath, zstdCompressSync(Buffer.from(v4Payload, "utf8")));
    const desktopHost = createDesktopHostPort();
    const decompressed = await desktopHost.readZstdText?.(zstdPath);
    assert.equal(decompressed, v4Payload);

    // Also test deepseekHarnessCollector via MemoryHostPort
    const memHost = new MemoryHostPort({ homedir: "/home/tester", platform: "darwin" });
    const now = Date.parse("2026-12-01T12:00:00Z");
    memHost.setFile(
      "/home/tester/.dsh/sessions/--demo--/session-dsh1/session.v4.jsonl.zstd",
      v4Payload,
      Date.parse("2026-12-01T09:09:00Z"),
    );
    const dshRes = await deepseekHarnessCollector.scan(memHost, { nowEpochMs: now });
    assert.equal(dshRes.sessions.length, 1);
    assert.equal(dshRes.sessions[0]?.title, "Synthetic DSH Zstd Run");
    assert.equal(dshRes.sessions[0]?.model, "deepseek-reasoner");
    assert.equal(dshRes.sessions[0]?.usage.totalTokens, 2000);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Orca agent-session-domain.db collapses onto matching native Antigravity session via handle.nativeId
  const host = new MemoryHostPort({ homedir: "/home/tester", platform: "darwin" });
  const now = Date.parse("2026-12-01T12:00:00Z");
  const nativeId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const agyPath = `/home/tester/.gemini/antigravity-cli/brain/${nativeId}/.system_generated/logs/transcript.jsonl`;
  host.setFile(
    agyPath,
    [
      JSON.stringify({ type: "USER_INPUT", timestamp: "2026-12-01T10:00:00Z", content: "Ship feature X" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: "2026-12-01T10:20:00Z",
        model: "gemini-3-pro",
        content: "Shipped feature X",
        input_tokens: 3000,
        output_tokens: 1000,
      }),
    ].join("\n"),
    Date.parse("2026-12-01T10:20:00Z"),
  );
  const orcaDb = "/home/tester/Library/Application Support/orca/agent-session-domain.db";
  host.setFile(orcaDb, "sqlite-placeholder", Date.parse("2026-12-01T10:20:00Z"));
  host.registerSqlite(orcaDb, () => [
    {
      session_id: "orca-sess-1",
      record_json: JSON.stringify({
        sessionId: "orca-sess-1",
        provider: "antigravity",
        conversationName: "Ship feature X",
        createdAt: "2026-12-01T10:00:00Z",
        updatedAt: "2026-12-01T10:20:00Z",
        options: { model: "gemini-3-pro" },
        providerHandleChain: [
          {
            linkId: "lnk-1",
            handle: { transport: "acp", agent: "antigravity", nativeId },
          },
        ],
      }),
    },
  ]);

  const agyRes = await antigravityCollector.scan(host, { nowEpochMs: now });
  const orcaRes = await orcaCollector.scan(host, { nowEpochMs: now });
  assert.equal(orcaRes.sessions.length, 1);
  assert.equal(orcaRes.sessions[0]?.nativeSessionId, nativeId);
  assert.equal(orcaRes.sessions[0]?.title, "Ship feature X");

  const dedup = deduplicateCollectedSessions([...agyRes.sessions, ...orcaRes.sessions]);
  assert.equal(dedup.deduplicatedCount, 1);
  assert.equal(dedup.sessions.length, 1);
  assert.equal(dedup.sessions[0]?.provider, "antigravity");
  assert.equal(dedup.sessions[0]?.hostedBy, "orca");

  // Also verify AgentDeckRuntime innerTrackSpans token sum matches todayMetrics.totalTokens
  // Use UTC day boundaries so UTC fixture timestamps remain deterministic regardless of runner TZ.
  const utcDayStart = (ms: number): number => {
    const d = new Date(ms);
    const sameDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 4, 0, 0, 0);
    return sameDay <= ms ? sameDay : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 1, 4, 0, 0, 0);
  };
  const utcDateKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const utcMinutesOfDay = (ms: number): number => {
    const d = new Date(ms);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  };
  const rt = new AgentDeckRuntime({
    host,
    getSettings: () => DEFAULT_V2_SETTINGS,
    now: () => now,
    dayStartEpochMs: utcDayStart,
    formatDateKey: utcDateKey,
    minutesOfDay: utcMinutesOfDay,
  });
  const snap = await rt.scanNow();
  const innerSum = snap.innerTrackSpans.reduce((acc, sp) => acc + (sp.tokens ?? 0), 0);
  assert.equal(innerSum, snap.dayMetrics.totalTokens);
  rt.dispose();
});

test("P1-1: readZstdText validates file type/size, supports leading-dash paths, and fails closed on overflow", async () => {
  const desktopHost = createDesktopHostPort();
  const tmpDir = mkdtempSync(path.join(tmpdir(), "spiral-zstd-p1-"));
  try {
    // 1. Directory path fails closed
    assert.equal(await desktopHost.readZstdText?.(tmpDir), undefined);

    // 2. Leading-dash filename (`-dash.zstd`) decompresses cleanly without CLI flag injection
    const dashFile = path.join(tmpDir, "-dash.zstd");
    const sample = '{"type":"session","title":"Dash Safe"}\n';
    writeFileSync(dashFile, zstdCompressSync(Buffer.from(sample, "utf8")));
    assert.equal(await desktopHost.readZstdText?.(dashFile), sample);

    // 3. Decompression bomb exceeding maxBytes fails closed (`undefined`)
    const bigPayload = "A".repeat(4096);
    const bombFile = path.join(tmpDir, "bomb.zstd");
    writeFileSync(bombFile, zstdCompressSync(Buffer.from(bigPayload, "utf8")));
    assert.equal(await desktopHost.readZstdText?.(bombFile, 128), undefined);

    // 4. spawnLocal with abortOnOverflow kills child & reports ok:false + truncated:true
    const overflow = await desktopHost.spawnLocal(
      process.execPath,
      ["-e", "process.stdout.write('X'.repeat(4096))"],
      { timeoutMs: 5_000, maxOutputBytes: 128, abortOnOverflow: true },
    );
    assert.equal(overflow.ok, false);
    assert.equal(overflow.truncated, true);
    assert.equal(overflow.errorCode, "output-limit-exceeded");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-3, P1-4, P2-1 & P2-6: idle days stay empty, capped multi-day sessions anchor to recent end, Cursor cursorDiskKV honors lastUpdatedAt, and Orca orders DESC", async () => {
  const host = new MemoryHostPort({ homedir: "/home/tester", platform: "darwin" });
  const now = Date.parse("2026-12-01T12:00:00Z");

  // P1-3a: Multi-burst Antigravity session (Nov 27 + Dec 1) must produce ZERO spans on idle day Nov 29
  const convId = "22222222-3333-4444-5555-666666666666";
  host.setFile(
    `/home/tester/.gemini/antigravity-cli/brain/${convId}/.system_generated/logs/transcript.jsonl`,
    [
      JSON.stringify({ type: "USER_INPUT", timestamp: "2026-11-27T09:00:00Z", content: "Burst 1" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", timestamp: "2026-11-27T09:10:00Z", content: "Done 1", input_tokens: 1000, output_tokens: 200 }),
      JSON.stringify({ type: "USER_INPUT", timestamp: "2026-12-01T10:00:00Z", content: "Burst 2" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", timestamp: "2026-12-01T10:15:00Z", content: "Done 2", input_tokens: 1000, output_tokens: 200 }),
    ].join("\n"),
    Date.parse("2026-12-01T10:15:00Z"),
  );
  const utcDayStart = (ms: number): number => {
    const d = new Date(ms);
    const sameDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 4, 0, 0, 0);
    return sameDay <= ms ? sameDay : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 1, 4, 0, 0, 0);
  };
  const utcDateKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const utcMinutesOfDay = (ms: number): number => {
    const d = new Date(ms);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  };
  const rt = new AgentDeckRuntime({
    host,
    getSettings: () => DEFAULT_V2_SETTINGS,
    now: () => now,
    dayStartEpochMs: utcDayStart,
    formatDateKey: utcDateKey,
    minutesOfDay: utcMinutesOfDay,
  });
  await rt.scanNow();
  assert.deepEqual(
    rt.innerTrackSpansForDateKey("2026-11-29"),
    [],
    "Idle day between multi-day bursts must NEVER fabricate a 24h fallback span",
  );
  assert.ok(rt.innerTrackSpansForDateKey("2026-12-01").length >= 1);
  rt.dispose();

  // P1-3b: extractSessionIntervals anchors capped activeMinutes at recent end (`lastActiveAt - activeMs`)
  const cappedIntervals = extractSessionIntervals({
    sessionId: "hermes-multi",
    provider: "hermes",
    title: "Multi-day Hermes",
    status: "completed",
    startedAtEpochMs: Date.parse("2026-11-25T08:00:00Z"),
    lastActiveAtEpochMs: Date.parse("2026-12-01T10:15:00Z"),
    activeMinutes: 12,
    usage: { totalTokens: 5000 },
    rounds: [],
    toolCalls: [],
  });
  assert.equal(cappedIntervals.length, 1);
  assert.equal(cappedIntervals[0]?.startMs, Date.parse("2026-12-01T10:03:00Z"));
  assert.equal(cappedIntervals[0]?.endMs, Date.parse("2026-12-01T10:15:00Z"));

  // P1-4: Cursor cursorDiskKV composerData:<id> honors lastUpdatedAt & workspaceUri and never inflates old composers to today
  const cursorDb = "/home/tester/Library/Application Support/Cursor/User/globalStorage/state.vscdb";
  host.setFile(cursorDb, "sqlite-placeholder", now); // DB file touched TODAY
  host.registerSqlite(cursorDb, (sql) =>
    sql.includes("cursorDiskKV")
      ? [
          {
            key: "composerData:old-comp-99",
            value: JSON.stringify({
              composerId: "old-comp-99",
              subtitle: "Historical Composer",
              createdAt: Date.parse("2026-11-01T08:00:00Z"),
              lastUpdatedAt: Date.parse("2026-11-20T15:00:00Z"),
              workspaceUri: "file:///home/tester/code/legacy-app",
            }),
          },
        ]
      : [],
  );
  const todayCursor = await cursorCollector.scan(host, {
    nowEpochMs: now,
    sinceEpochMs: Date.parse("2026-12-01T00:00:00Z"),
  });
  assert.equal(todayCursor.sessions.length, 0, "Historical cursorDiskKV composer must NOT leak into today");
  const fullCursor = await cursorCollector.scan(host, {
    nowEpochMs: now,
    sinceEpochMs: Date.parse("2026-11-15T00:00:00Z"),
  });
  assert.equal(fullCursor.sessions.length, 1);
  assert.equal(fullCursor.sessions[0]?.lastActiveAtEpochMs, Date.parse("2026-11-20T15:00:00Z"));
  assert.equal(fullCursor.sessions[0]?.projectName, "legacy-app");
  assert.ok((fullCursor.sessions[0]?.activeMinutes ?? 999) <= 15);

  // P2-1: Orca SQLite query orders by rowid DESC LIMIT 300
  const orcaDb = "/home/tester/Library/Application Support/orca/agent-session-domain.db";
  const observedOrcaSql: string[] = [];
  host.setFile(orcaDb, "sqlite-placeholder", now);
  host.registerSqlite(orcaDb, (sql) => {
    observedOrcaSql.push(sql);
    return [];
  });
  await orcaCollector.scan(host, { nowEpochMs: now });
  assert.match(observedOrcaSql[0] ?? "", /ORDER BY rowid DESC LIMIT 300/);

  // P2-6: Grok Bot .blob accepts ISO string timestamps via asEpochMs
  host.setFile(
    "/home/tester/Library/Application Support/Grok Bot/sand-client-persistence/iso.blob",
    JSON.stringify({
      schemaVersion: 1,
      value: {
        rows: [
          {
            id: "gb-iso-1",
            title: "ISO Timestamp Chat",
            path: "/home/tester/code/iso-app",
            createdAt: "2026-12-01T09:00:00Z",
            updatedAt: "2026-12-01T09:14:00Z",
          },
        ],
      },
    }),
    now,
  );
  const gbIso = await grokBotCollector.scan(host, { nowEpochMs: now });
  assert.equal(gbIso.sessions.length, 1);
  assert.equal(gbIso.sessions[0]?.activeMinutes, 14);
});

test("DesktopHostPort augments POSIX GUI PATH without reordering/duplicating existing entries and formats ENOENT cleanly", async () => {
  const augmented = augmentPosixPath("/usr/bin:/bin:/usr/local/bin", "/home/tester", "darwin");
  const parts = augmented.split(":");
  // Existing PATH precedence preserved verbatim at the front
  assert.deepEqual(parts.slice(0, 3), ["/usr/bin", "/bin", "/usr/local/bin"]);
  // Missing standard user/Homebrew dirs appended once each
  assert.equal(parts.filter((p) => p === "/usr/local/bin").length, 1);
  assert.ok(parts.includes("/opt/homebrew/bin"));
  assert.ok(parts.includes("/home/tester/.local/bin"));
  assert.ok(parts.includes("/home/tester/.local/share/mise/shims"));
  assert.ok(parts.includes("/home/tester/.volta/bin"));
  assert.ok(parts.includes("/home/tester/.npm-global/bin"));
  assert.ok(parts.includes("/home/tester/.cargo/bin"));

  // Windows PATH is untouched
  assert.equal(
    augmentPosixPath("C:\\Windows\\System32", "C:\\Users\\tester", "win32"),
    "C:\\Windows\\System32",
  );

  // Readable ENOENT error formatting
  assert.equal(formatSpawnErrorMessage("codex", "ENOENT"), "Command not found in PATH: codex");

  const desktopHost = createDesktopHostPort();
  const missing = await desktopHost.spawnLocal("spiral-day-nonexistent-cli-bin-xyz", [], {
    timeoutMs: 3_000,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, "ENOENT");
  assert.equal(missing.stderr, "Command not found in PATH: spiral-day-nonexistent-cli-bin-xyz");
});
