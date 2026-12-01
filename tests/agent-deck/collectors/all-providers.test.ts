import assert from "node:assert/strict";
import test from "node:test";

import {
  BUILTIN_COLLECTORS,
  BUILTIN_PROVIDER_CATALOG,
  detectInstalledProviders,
  MAX_PRIMARY_AGENTS,
  normalizePrimaryAgents,
  resolveCollectorScanWindows,
} from "../../../src/agent-deck/collectors/builtin-registry.ts";
import { IncrementalJsonlCursorStore } from "../../../src/agent-deck/collectors/jsonl-cursor.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";

test("all 19+ built-in providers (5 intl + 5 oss + 9 cn + orca + trae) detect and collect sessions cleanly", async () => {
  assert.ok(BUILTIN_PROVIDER_CATALOG.length >= 21);
  assert.equal(BUILTIN_COLLECTORS.length, BUILTIN_PROVIDER_CATALOG.length);

  const now = 1_760_000_000_000;
  const started = now - 20 * 60_000;
  const home = "/Users/dev";
  const host = new MemoryHostPort({
    homedir: home,
    env: {
      HERMES_HOME: `${home}/.hermes-custom`,
      MINIMAX_DATA_DIR: `${home}/.minimax-custom`,
    },
    defaultMtimeMs: now - 60_000,
  });

  // 1. Claude Code (main + sidechain subagent + cache tokens + native summary title)
  host.setFile(
    `${home}/.claude/projects/spiral/sess-claude-1.jsonl`,
    [
      JSON.stringify({ type: "summary", sessionId: "claude-1", summary: "Refactor Spiral Core", cwd: "/repo/spiral" }),
      JSON.stringify({
        sessionId: "claude-1",
        role: "user",
        content: "Refactor parser",
        timestamp: started,
        cwd: "/repo/spiral",
      }),
      JSON.stringify({
        sessionId: "claude-1",
        role: "assistant",
        content: "Done refactoring parser",
        model: "claude-opus-4-6",
        timestamp: now - 5 * 60_000,
        usage: { input_tokens: 10_000, output_tokens: 2_500, cache_read_input_tokens: 40_000 },
      }),
    ].join("\n") + "\n",
    now - 5 * 60_000,
  );
  host.setFile(
    `${home}/.claude/projects/spiral/sess-claude-sub.jsonl`,
    JSON.stringify({
      isSidechain: true,
      sessionId: "claude-1",
      agentId: "sub-a",
      role: "user",
      content: "Check edge cases",
      timestamp: now - 10 * 60_000,
    }) + "\n",
    now - 10 * 60_000,
  );

  // 2. Codex
  host.setFile(
    `${home}/.codex/sessions/2026/12/01/rollout-1.jsonl`,
    [
      JSON.stringify({ type: "session_meta", timestamp: started, payload: { id: "codex-1", cwd: "/repo/spiral", model: "gpt-5.4" } }),
      JSON.stringify({ type: "response_item", timestamp: started + 60_000, payload: { role: "user", content: "Write dedup tests" } }),
      JSON.stringify({ type: "response_item", timestamp: now - 60_000, payload: { role: "assistant", content: "Tests added" } }),
      JSON.stringify({ type: "event_msg", timestamp: now - 60_000, payload: { type: "token_count", info: { total_token_usage: { input_tokens: 8_000, output_tokens: 2_000 } } } }),
    ].join("\n") + "\n",
    now - 60_000,
  );

  // 3. Antigravity
  host.setFile(`${home}/.gemini/antigravity/brain/conv-agy-1/task.md`, "# Build Agent Deck\n- [x] Done\n", now - 60_000);
  host.setFile(
    `${home}/.gemini/antigravity/brain/conv-agy-1/.system_generated/logs/transcript.jsonl`,
    [
      JSON.stringify({ role: "user", content: "Build Wave 2", timestamp: started }),
      JSON.stringify({ role: "assistant", content: "Implemented Wave 2", timestamp: now - 60_000, usage: { total_tokens: 15_000 } }),
    ].join("\n") + "\n",
    now - 60_000,
  );

  // 4. Cursor
  host.setFile(`${home}/.cursor/hooks.json`, JSON.stringify({ hooks: {} }), now - 60_000);
  host.setFile(
    `${home}/.cursor/sessions/cur-1.json`,
    JSON.stringify({ id: "cursor-1", title: "Cursor Composer Fix", cwd: "/repo/app", startedAt: started, updatedAt: now - 60_000 }),
    now - 60_000,
  );

  // 5. Gemini CLI
  host.setFile(
    `${home}/.gemini/tmp/proj1/chats/chat-1.json`,
    JSON.stringify({
      sessionId: "gem-1",
      model: "gemini-2.5-pro",
      messages: [
        { role: "user", content: "Explain architecture", timestamp: started },
        { role: "model", content: "Here is the overview", timestamp: now - 60_000, usage: { total_tokens: 6_000 } },
      ],
    }),
    now - 60_000,
  );

  // 6. OpenCode (SQLite)
  host.registerSqlite(`${home}/.local/share/opencode/opencode.db`, () => [
    { id: "oc-1", title: "OpenCode Session", directory: "/repo/oc", time_created: started, time_updated: now - 60_000, total_tokens: 9_000 },
  ]);

  // 7. Hermes ($HERMES_HOME)
  host.setFile(
    `${home}/.hermes-custom/sessions/h1.jsonl`,
    JSON.stringify({ sessionId: "hermes-1", role: "user", content: "Run hermes audit", timestamp: now - 60_000 }) + "\n",
    now - 60_000,
  );

  // 8. Grok Bot
  host.setFile(
    `${home}/Library/Application Support/Grok Bot/sand-client-persistence/g1.json`,
    JSON.stringify({ id: "grok-1", title: "Grok Bot Research", startedAt: started, updatedAt: now - 60_000 }),
    now - 60_000,
  );

  // 9. T3 Code (container aggregator)
  host.setFile(
    `${home}/.t3/sessions/t3-1.json`,
    JSON.stringify({ id: "t3-1", nativeSessionId: "claude-1", title: "T3 Wrapper", cwd: "/repo/spiral", startedAt: started, updatedAt: now - 60_000 }),
    now - 60_000,
  );

  // 10. Muse
  host.setFile(
    `${home}/Library/Caches/TensorX/muse-1.json`,
    JSON.stringify({ id: "muse-1", title: "Muse Creative Session", startedAt: started, updatedAt: now - 60_000 }),
    now - 60_000,
  );

  // 11-17. Directory-based CN providers
  const dirFixtures: readonly [string, string][] = [
    [`${home}/.dsh/sessions/dsh-1.jsonl`, "deepseek-1"],
    [`${home}/.minimax-custom/sessions/mm-1.jsonl`, "minimax-1"],
    [`${home}/.qwenworkcn/projects/p/qw-1.jsonl`, "qwen-1"],
    [`${home}/.qoder/projects/p/qo-1.jsonl`, "qoder-1"],
    [`${home}/.workbuddy/projects/p/wb-1.jsonl`, "workbuddy-1"],
    [`${home}/.kimi/sessions/km-1.jsonl`, "kimi-1"],
    [`${home}/Library/Application Support/DoubaoWork/db-1.json`, "doubao-1"],
    [`${home}/.orca/sessions/orca-1.json`, "orca-1"],
    [`${home}/.trae/sessions/trae-1.json`, "trae-1"],
  ];
  for (const [filePath, sid] of dirFixtures) {
    const content = filePath.endsWith(".jsonl")
      ? JSON.stringify({ sessionId: sid, role: "user", content: `Task for ${sid}`, timestamp: now - 60_000 }) + "\n"
      : JSON.stringify({ id: sid, title: `Task for ${sid}`, startedAt: started, updatedAt: now - 60_000 });
    host.setFile(filePath, content, now - 60_000);
  }

  // 18. TeleAgent (SQLite)
  host.registerSqlite(`${home}/.local/share/TeleAgent/users/u1/teleagent.db`, () => [
    { id: "tele-1", title: "TeleAgent Task", created_at: started, updated_at: now - 60_000 },
  ]);

  // 19. Cindy (SQLite container aggregator)
  host.registerSqlite(`${home}/Library/Application Support/Cindy/cindy-main.db`, () => [
    { id: "cindy-1", native_session_id: "codex-1", title: "Cindy Container", cwd: "/repo/spiral", created_at: started, updated_at: now - 60_000 },
  ]);

  // Verify ALL 21 built-in providers detect as installed!
  const detected = await detectInstalledProviders(host, [], ["claude", "codex", "antigravity"]);
  assert.equal(detected.length, BUILTIN_PROVIDER_CATALOG.length);
  assert.equal(detected.every((d) => d.installed), true);
  // Primary rule caps at MAX_PRIMARY_AGENTS (2)
  assert.equal(detected.filter((d) => d.isPrimary).length, MAX_PRIMARY_AGENTS);
  assert.deepEqual(normalizePrimaryAgents(["claude", "codex", "antigravity"]), ["claude", "codex"]);

  // Scan every single collector and verify each yields >= 1 normalized session!
  const cursorStore = new IncrementalJsonlCursorStore();
  for (const collector of BUILTIN_COLLECTORS) {
    const result = await collector.scan(host, { nowEpochMs: now, cursorStore });
    assert.equal(result.installed, true, `${collector.catalog.id} should be installed`);
    assert.ok(result.sessions.length >= 1, `${collector.catalog.id} should collect at least 1 session`);
    if (collector.catalog.id === "claude") {
      const main = result.sessions.find((s) => s.sessionId === "claude-1");
      const sub = result.sessions.find((s) => s.parentSessionId === "claude-1");
      assert.equal(main?.title, "Refactor Spiral Core");
      assert.equal(main?.usage.cacheReadTokens, 40_000);
      assert.ok(sub, "Claude sidechain subagent should link parentSessionId");
    }
    if (collector.catalog.id === "t3-code" || collector.catalog.id === "cindy" || collector.catalog.id === "orca") {
      assert.equal(result.sessions[0]!.isContainerAggregator, true);
    }
  }

  // Primary-agent scan window rule: primaries get 30d history, secondaries get today-only
  const todayStart = now - 6 * 3_600_000;
  const windows = resolveCollectorScanWindows(BUILTIN_COLLECTORS, ["claude", "codex"], todayStart, 30);
  const claudeWin = windows.find((w) => w.collector.catalog.id === "claude")!;
  const kimiWin = windows.find((w) => w.collector.catalog.id === "kimi-code")!;
  assert.equal(claudeWin.isPrimary, true);
  assert.equal(claudeWin.sinceEpochMs, todayStart - 29 * 86_400_000);
  assert.equal(kimiWin.isPrimary, false);
  assert.equal(kimiWin.sinceEpochMs, todayStart);
});
