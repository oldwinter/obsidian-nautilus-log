import assert from "node:assert/strict";
import test from "node:test";

import { claudeCollector, codexCollector } from "../../../src/agent-deck/collectors/providers/intl-providers.ts";
import { opencodeCollector } from "../../../src/agent-deck/collectors/providers/oss-providers.ts";
import {
  deepseekHarnessCollector,
  qoderCollector,
  workbuddyCollector,
} from "../../../src/agent-deck/collectors/providers/cn-providers.ts";
import { IncrementalJsonlCursorStore } from "../../../src/agent-deck/collectors/jsonl-cursor.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";

const now = Date.UTC(2026, 11, 1, 12, 0, 0);
const minutesAgo = (minutes: number) => now - minutes * 60_000;

test("Claude Code collector extracts TodoWrite steps, live action, approval wait, HITLIMIT, call and prompt counts", async () => {
  const home = "/Users/dev";
  const host = new MemoryHostPort({ homedir: home, defaultMtimeMs: minutesAgo(1) });
  const file = `${home}/.claude/projects/spiral/sess-claude-1.jsonl`;
  host.setFile(
    file,
    [
      JSON.stringify({ type: "summary", sessionId: "claude-1", summary: "Add search", cwd: "/repo/app" }),
      JSON.stringify({ sessionId: "claude-1", role: "user", content: "Add full-text search", timestamp: minutesAgo(20) }),
      JSON.stringify({
        sessionId: "claude-1",
        type: "assistant",
        timestamp: minutesAgo(15),
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-1",
              name: "TodoWrite",
              input: {
                todos: [
                  { content: "Design schema", status: "completed" },
                  { content: "Implement search", status: "in_progress" },
                  { content: "Add tests", status: "pending" },
                ],
              },
            },
          ],
        },
      }),
      JSON.stringify({
        sessionId: "claude-1",
        type: "permission_request",
        tool_name: "Write",
        tool_input: { file_path: "src/search.ts" },
        timestamp: minutesAgo(2),
      }),
    ].join("\n") + "\n",
    minutesAgo(1),
  );

  const cursorStore = new IncrementalJsonlCursorStore();
  const first = await claudeCollector.scan(host, { nowEpochMs: now, cursorStore });
  assert.equal(first.installed, true);
  const session = first.sessions.find((s) => s.sessionId === "claude-1");
  assert.ok(session);
  assert.equal(session.status, "waiting-reply");
  assert.equal(session.progress?.completedSteps, 1);
  assert.equal(session.progress?.totalSteps, 3);
  assert.equal(session.progress?.currentAction, "Implement search");
  assert.equal(session.progress?.pendingApprovalTool, "Write");
  assert.equal(session.progress?.pendingApprovalTarget, "src/search.ts");
  assert.equal(session.toolCallCount, 1);
  assert.equal(session.userPromptCount, 1);
  assert.equal(session.title, "Add search");

  host.appendFile(
    file,
    JSON.stringify({
      sessionId: "claude-1",
      type: "error",
      error: { type: "rate_limit_error", message: "429 usage limit reached" },
      timestamp: minutesAgo(1),
    }) + "\n",
    minutesAgo(0.5),
  );
  const second = await claudeCollector.scan(host, { nowEpochMs: now, cursorStore });
  const hitLimit = second.sessions.find((s) => s.sessionId === "claude-1");
  assert.ok(hitLimit);
  assert.equal(hitLimit.status, "rate-limited");
  assert.equal(hitLimit.progress?.pendingApprovalTool, undefined);
});

test("Codex collector extracts update_plan steps, exec approval, HITLIMIT, and call/prompt counts", async () => {
  const home = "/Users/dev";
  const host = new MemoryHostPort({ homedir: home, defaultMtimeMs: minutesAgo(1) });
  const file = `${home}/.codex/sessions/2026/12/01/rollout-1.jsonl`;
  host.setFile(
    file,
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: minutesAgo(20),
        payload: { id: "codex-1", cwd: "/repo/api", model: "gpt-5.4" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: minutesAgo(18),
        payload: { role: "user", content: "Fix login flow" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: minutesAgo(10),
        payload: {
          type: "function_call",
          name: "update_plan",
          arguments: JSON.stringify({
            plan: [
              { step: "Inspect auth", status: "completed" },
              { step: "Patch login", status: "in_progress" },
            ],
          }),
        },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: minutesAgo(2),
        payload: { type: "exec_approval_request", call_id: "call-1", command: "rm -rf build" },
      }),
    ].join("\n") + "\n",
    minutesAgo(1),
  );

  const first = await codexCollector.scan(host, { nowEpochMs: now });
  const session = first.sessions.find((s) => s.sessionId === "codex-1");
  assert.ok(session);
  assert.equal(session.status, "waiting-reply");
  assert.equal(session.progress?.completedSteps, 1);
  assert.equal(session.progress?.totalSteps, 2);
  assert.equal(session.progress?.currentAction, "Patch login");
  assert.equal(session.progress?.pendingApprovalTool, "exec_command");
  assert.equal(session.progress?.pendingApprovalTarget, "rm -rf build");
  assert.equal(session.toolCallCount, 1);
  assert.equal(session.userPromptCount, 1);

  const cursorStore = new IncrementalJsonlCursorStore();
  const limitedHost = new MemoryHostPort({ homedir: home, defaultMtimeMs: minutesAgo(1) });
  limitedHost.setFile(
    file,
    [
      JSON.stringify({ type: "session_meta", timestamp: minutesAgo(10), payload: { id: "codex-2", cwd: "/repo/api" } }),
      JSON.stringify({ type: "response_item", timestamp: minutesAgo(9), payload: { role: "user", content: "Run" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: minutesAgo(1),
        payload: { type: "error", message: "429 Too Many Requests: rate limit exceeded" },
      }),
    ].join("\n") + "\n",
    minutesAgo(1),
  );
  const limited = await codexCollector.scan(limitedHost, { nowEpochMs: now, cursorStore });
  const limitedSession = limited.sessions.find((s) => s.sessionId === "codex-2");
  assert.ok(limitedSession);
  assert.equal(limitedSession.status, "rate-limited");
});

test("OpenCode discovers $XDG_DATA_HOME DBs, reads message/part counts, and detects rate limits in JSON fallback", async () => {
  const home = "/Users/dev";
  const xdg = "/custom/xdg";
  const host = new MemoryHostPort({
    homedir: home,
    env: { XDG_DATA_HOME: xdg },
    defaultMtimeMs: minutesAgo(1),
  });
  host.registerSqlite(`${xdg}/opencode/opencode.db`, () => [
    {
      session_id: "oc-1",
      title: "OpenCode Task",
      cwd: "/repo/oc",
      model: "gpt-5.4",
      started_at: minutesAgo(20),
      updated_at: minutesAgo(1),
      status: "running",
      tool_call_count: 7,
      user_prompt_count: 3,
    },
  ]);

  const first = await opencodeCollector.scan(host, { nowEpochMs: now });
  assert.equal(first.installed, true);
  const session = first.sessions.find((s) => s.sessionId === "oc-1");
  assert.ok(session);
  assert.equal(session.status, "running");
  assert.equal(session.toolCallCount, 7);
  assert.equal(session.userPromptCount, 3);

  // macOS Application Support fallback path
  const macHost = new MemoryHostPort({ homedir: home, defaultMtimeMs: minutesAgo(1) });
  macHost.registerSqlite(`${home}/Library/Application Support/opencode/opencode.db`, () => [
    {
      session_id: "oc-mac",
      title: "Mac OpenCode",
      started_at: minutesAgo(10),
      updated_at: minutesAgo(1),
      status: "completed",
    },
  ]);
  const macScan = await opencodeCollector.scan(macHost, { nowEpochMs: now });
  assert.ok(macScan.sessions.some((s) => s.sessionId === "oc-mac"));

  // JSON fallback with a rate-limit assistant reply
  const jsonHost = new MemoryHostPort({
    homedir: home,
    env: { XDG_DATA_HOME: xdg },
    defaultMtimeMs: minutesAgo(1),
  });
  jsonHost.setFile(
    `${xdg}/opencode/storage/session/oc-json.json`,
    JSON.stringify({
      sessionId: "oc-json",
      title: "OpenCode JSON",
      messages: [
        { role: "user", content: "Run the audit", timestamp: minutesAgo(10) },
        { role: "assistant", content: "429 rate_limit_error: usage limit reached", timestamp: minutesAgo(1) },
      ],
    }),
    minutesAgo(1),
  );
  const jsonScan = await opencodeCollector.scan(jsonHost, { nowEpochMs: now });
  const jsonSession = jsonScan.sessions.find((s) => s.sessionId === "oc-json");
  assert.ok(jsonSession);
  assert.equal(jsonSession.status, "rate-limited");
});

test("DeepSeek Harness parses tool calls, plans, approvals, and rate limits from JSONL and .zstd", async () => {
  const home = "/Users/dev";
  const host = new MemoryHostPort({ homedir: home, defaultMtimeMs: minutesAgo(1) });
  host.setFile(
    `${home}/.dsh/sessions/dsh-1.jsonl`,
    [
      JSON.stringify({ type: "session", id: "dsh-1", cwd: "/repo/ds", time: minutesAgo(20) }),
      JSON.stringify({ type: "user/message", data: { content: "Audit repo" }, time: minutesAgo(18) }),
      JSON.stringify({
        type: "tool/call",
        data: {
          name: "update_plan",
          arguments: {
            plan: [
              { step: "Scan", status: "completed" },
              { step: "Fix", status: "in_progress" },
            ],
          },
        },
        time: minutesAgo(10),
      }),
      JSON.stringify({
        type: "permission/request",
        data: { tool_name: "Bash", command: "rm -rf dist" },
        time: minutesAgo(2),
      }),
    ].join("\n") + "\n",
    minutesAgo(1),
  );
  host.setFile(
    `${home}/.dsh/sessions/dsh-rate.jsonl.zstd`,
    [
      JSON.stringify({ type: "session", id: "dsh-rate", cwd: "/repo/ds", time: minutesAgo(20) }),
      JSON.stringify({ type: "user/message", data: { content: "Run" }, time: minutesAgo(18) }),
      JSON.stringify({ type: "error", data: { message: "quota exceeded" }, time: minutesAgo(1) }),
    ].join("\n"),
    minutesAgo(1),
  );

  const result = await deepseekHarnessCollector.scan(host, { nowEpochMs: now });
  const session = result.sessions.find((s) => s.sessionId === "dsh-1");
  assert.ok(session);
  assert.equal(session.status, "waiting-reply");
  assert.equal(session.progress?.completedSteps, 1);
  assert.equal(session.progress?.totalSteps, 2);
  assert.equal(session.progress?.currentAction, "Fix");
  assert.equal(session.progress?.pendingApprovalTool, "Bash");
  assert.equal(session.progress?.pendingApprovalTarget, "rm -rf dist");
  assert.equal(session.toolCallCount, 1);
  assert.equal(session.userPromptCount, 1);

  const limited = result.sessions.find((s) => s.sessionId === "dsh-rate");
  assert.ok(limited);
  assert.equal(limited.status, "rate-limited");
});

test("Qoder and WorkBuddy expand env/macOS roots and normalize tool, approval, step, and subagent records", async () => {
  const home = "/Users/dev";
  const qoderHost = new MemoryHostPort({
    homedir: home,
    env: { QODER_DATA_DIR: "/custom/qoder" },
    defaultMtimeMs: minutesAgo(1),
  });
  qoderHost.setFile(
    "/custom/qoder/sessions/q1.jsonl",
    [
      JSON.stringify({
        type: "session",
        sessionId: "qoder-1",
        parentSessionId: "qoder-parent",
        title: "Qoder Task",
        cwd: "/repo/q",
        timestamp: minutesAgo(20),
      }),
      JSON.stringify({ type: "user_message", data: { content: "Fix query" }, timestamp: minutesAgo(18) }),
      JSON.stringify({
        type: "tool_call",
        data: {
          name: "TodoWrite",
          input: {
            todos: [
              { content: "Scan", status: "completed" },
              { content: "Patch", status: "in_progress" },
            ],
          },
        },
        timestamp: minutesAgo(10),
      }),
      JSON.stringify({
        type: "permission_request",
        data: { tool_name: "Write", path: "src/q.ts" },
        timestamp: minutesAgo(2),
      }),
    ].join("\n") + "\n",
    minutesAgo(1),
  );

  const qoderRes = await qoderCollector.scan(qoderHost, { nowEpochMs: now });
  assert.equal(qoderRes.installed, true);
  const qoderSession = qoderRes.sessions.find((s) => s.sessionId === "qoder-1");
  assert.ok(qoderSession);
  assert.equal(qoderSession.parentSessionId, "qoder-parent");
  assert.equal(qoderSession.progress?.completedSteps, 1);
  assert.equal(qoderSession.progress?.totalSteps, 2);
  assert.equal(qoderSession.progress?.currentAction, "Patch");
  assert.equal(qoderSession.progress?.pendingApprovalTool, "Write");
  assert.equal(qoderSession.progress?.pendingApprovalTarget, "src/q.ts");
  assert.equal(qoderSession.toolCallCount, 1);
  assert.equal(qoderSession.userPromptCount, 1);

  const wbHost = new MemoryHostPort({ homedir: home, defaultMtimeMs: minutesAgo(1) });
  wbHost.setFile(
    `${home}/Library/Application Support/WorkBuddy/sessions/w1.json`,
    JSON.stringify({
      sessionId: "wb-1",
      title: "WorkBuddy Task",
      messages: [
        { role: "user", content: "Draft release notes", timestamp: minutesAgo(10) },
        {
          type: "tool_call",
          data: { name: "update_plan", input: { plan: [{ step: "Write draft", status: "in_progress" }] } },
          timestamp: minutesAgo(5),
        },
        { role: "assistant", content: "Drafted", timestamp: minutesAgo(1) },
      ],
    }),
    minutesAgo(1),
  );
  const wbRes = await workbuddyCollector.scan(wbHost, { nowEpochMs: now });
  assert.equal(wbRes.installed, true);
  const wbSession = wbRes.sessions.find((s) => s.sessionId === "wb-1");
  assert.ok(wbSession);
  assert.equal(wbSession.progress?.totalSteps, 1);
  assert.equal(wbSession.progress?.currentAction, "Write draft");
  assert.equal(wbSession.toolCallCount, 1);
  assert.equal(wbSession.userPromptCount, 1);
});
