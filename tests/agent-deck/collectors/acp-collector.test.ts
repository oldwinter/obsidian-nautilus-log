import assert from "node:assert/strict";
import test from "node:test";

import {
  createCustomAcpCollector,
  validateCustomAcpConfig,
} from "../../../src/agent-deck/collectors/acp-collector.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";

test("Custom ACP validates configs cleanly and collects from local sessionDir, local CLI, and SSH CLI", async () => {
  assert.equal(validateCustomAcpConfig({ id: "bad slug!", command: "kiro" }), undefined);
  assert.equal(validateCustomAcpConfig({ id: "empty-target" }), undefined);

  const localConfig = validateCustomAcpConfig({
    id: "kiro",
    displayName: "Kiro CLI",
    command: "kiro",
    sessionDir: "~/.kiro/sessions",
    enabled: true,
  });
  assert.ok(localConfig);
  assert.equal(localConfig.id, "acp:kiro");

  const sshConfig = validateCustomAcpConfig({
    id: "acp:vibe-remote",
    displayName: "Mistral Vibe (SSH)",
    command: "vibe",
    sshHost: "dev@gpu-box",
    enabled: true,
  });
  assert.ok(sshConfig);
  assert.equal(sshConfig.id, "acp:vibe-remote");

  const now = 1_760_000_000_000;
  const host = new MemoryHostPort({ homedir: "/Users/dev" });
  host.setFile(
    "/Users/dev/.kiro/sessions/k1.jsonl",
    JSON.stringify({ sessionId: "kiro-file-1", role: "user", content: "Audit API", timestamp: now - 60_000 }) + "\n",
    now - 60_000,
  );
  host.setSpawnHandler((cmd, args) => {
    if (cmd === "kiro" && args.includes("--list-sessions")) {
      return {
        ok: true,
        exitCode: 0,
        stdout: JSON.stringify([{ id: "kiro-cli-2", title: "Kiro CLI Live", startedAt: now - 300_000, updatedAt: now }]),
        stderr: "",
        timedOut: false,
      };
    }
    if (
      cmd === "ssh"
      && args[0] === "-o"
      && args[1] === "BatchMode=yes"
      && args[2] === "--"
      && args[3] === "dev@gpu-box"
      && args[4] === "'vibe' '--list-sessions' '--json'"
    ) {
      return {
        ok: true,
        exitCode: 0,
        stdout: JSON.stringify({
          sessions: [{ id: "vibe-ssh-1", title: "Remote GPU Fine-tune", startedAt: now - 600_000, updatedAt: now }],
        }),
        stderr: "",
        timedOut: false,
      };
    }
    return { ok: true, exitCode: 0, stdout: "1.0.0", stderr: "", timedOut: false };
  });

  const localCollector = createCustomAcpCollector(localConfig);
  assert.equal(await localCollector.detect(host), true);
  const localRes = await localCollector.scan(host, { nowEpochMs: now });
  assert.equal(localRes.installed, true);
  assert.equal(localRes.sessions.length, 2);

  const sshCollector = createCustomAcpCollector(sshConfig);
  assert.equal(await sshCollector.detect(host), true);
  const sshRes = await sshCollector.scan(host, { nowEpochMs: now });
  assert.equal(sshRes.installed, true);
  assert.equal(sshRes.sessions.length, 1);
  assert.equal(sshRes.sessions[0]!.title, "Remote GPU Fine-tune");
});
