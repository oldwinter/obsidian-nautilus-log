#!/usr/bin/env node
/**
 * Spiral Day — Standalone Read-Only Vault Context Layer CLI & Stdio MCP Server (`M14`).
 *
 * Usage (CLI):
 *   node scripts/context-layer-query.mjs --vault /path/to/vault --query "BlockWriteQueue" [--limit 5] [--mode all|memories|notes] [--json]
 *
 * Usage (MCP stdio server):
 *   node scripts/context-layer-query.mjs --mcp --vault /path/to/vault [--memory-folder 记忆]
 *
 * Local-only, zero external dependencies, hard-excludes `private: true`, `#private`, and AI auto-log subtrees.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([".obsidian", ".git", ".trash", "node_modules", ".stfolder"]);

function isPrivateMarkdown(relPath, content) {
  const lines = content.split(/\r?\n/);
  let bodyStart = 0;
  if (lines[0]?.replace(/^\uFEFF/, "") === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line === "---" || line === "...") {
        bodyStart = i + 1;
        break;
      }
      if (/^private[ \t]*:[ \t]*true\b/i.test(line)) return true;
      if (/^tags[ \t]*:[^\n]*\bprivate\b/i.test(line)) return true;
      if (/^[ \t]*-[ \t]*["']?#?private["']?[ \t]*$/i.test(line)) return true;
    }
  }
  let inFence = false;
  let fenceChar = "";
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;
    const withoutCode = line.replace(/`[^`]*`/g, " ");
    if (/(?:^|\s)#private(?:\s|$|[.,，。；;!?])/i.test(withoutCode)) return true;
    if (/<!--\s*(?:private|encrypted)\s*-->/i.test(withoutCode)) return true;
  }
  return /(?:^|\/)private\//i.test(relPath);
}

function stripFrontmatterAndAiSubtrees(content) {
  const lines = content.split(/\r?\n/);
  let start = 0;
  if (lines[0]?.replace(/^\uFEFF/, "") === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === "---" || lines[i] === "...") {
        start = i + 1;
        break;
      }
    }
  }
  const kept = [];
  let skipIndent = null;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    const ws = /^([ \t]*)/.exec(line)[1];
    const indent = ws.replace(/\t/g, "    ").length;
    if (skipIndent !== null) {
      if (line.trim() === "" || indent <= skipIndent) {
        skipIndent = null;
      } else {
        continue;
      }
    }
    if (/^[ \t]*[-+*][ \t]+(?:🤖|🔗|⏱|[①②③④⑤⑥⑦⑧⑨⑩]\s)/.test(line)) {
      skipIndent = indent;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function parseFrontmatterFields(content) {
  const fields = new Map();
  const lines = content.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return fields;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === "---" || line === "...") break;
    const m = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (m) {
      fields.set(m[1].toLowerCase(), m[2].trim().replace(/^["']|["']$/g, ""));
    }
  }
  return fields;
}

function walkVaultMarkdown(vaultDir, currentDir = vaultDir, results = []) {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkVaultMarkdown(vaultDir, full, results);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const relPath = path.relative(vaultDir, full).replaceAll("\\", "/");
      try {
        const st = statSync(full);
        if (st.size > 2 * 1024 * 1024) continue;
        const content = readFileSync(full, "utf8");
        results.push({ relPath, content });
      } catch {
        // skip unreadable file
      }
    }
  }
  return results;
}

function buildTrigrams(text) {
  const norm = text.toLowerCase().replace(/\s+/g, " ").trim();
  const grams = new Set();
  if (norm.length < 3) {
    if (norm.length > 0) grams.add(norm);
    return grams;
  }
  for (let i = 0; i <= norm.length - 3; i += 1) {
    grams.add(norm.slice(i, i + 3));
  }
  return grams;
}

function scorePureTrigram(query, title, body) {
  const qLower = query.toLowerCase().trim();
  if (!qLower) return 1;
  const hay = `${title}\n${body}`.toLowerCase();
  let score = 0;
  if (title.toLowerCase().includes(qLower)) score += 20;
  if (hay.includes(qLower)) score += 10;

  const qGrams = buildTrigrams(qLower);
  if (qGrams.size > 0) {
    const hayGrams = buildTrigrams(hay.slice(0, 8000));
    let overlap = 0;
    for (const g of qGrams) {
      if (hayGrams.has(g)) overlap += 1;
    }
    score += (overlap / qGrams.size) * 15;
  }

  const tokens = qLower.split(/[\s,.;:!?/\\()[\]{}，。；：！？]+/).filter((t) => t.length >= 2);
  for (const tok of tokens) {
    if (title.toLowerCase().includes(tok)) score += 4;
    else if (hay.includes(tok)) score += 2;
  }
  return Number(score.toFixed(3));
}

async function scoreWithOptionalSqliteFts5(docs, query) {
  if (!query.trim() || docs.length === 0) return null;
  try {
    const sqliteMod = await import("node:sqlite");
    if (!sqliteMod?.DatabaseSync) return null;
    const db = new sqliteMod.DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE docs USING fts5(path UNINDEXED, title, body, tokenize='trigram');");
      const insert = db.prepare("INSERT INTO docs (path, title, body) VALUES (?, ?, ?)");
      for (const doc of docs) insert.run(doc.path, doc.title, doc.body);
      const q = `"${query.replaceAll('"', '""')}"`;
      const rows = db
        .prepare("SELECT path, bm25(docs) AS rank FROM docs WHERE docs MATCH ? ORDER BY rank LIMIT 50")
        .all(q);
      const boostByPath = new Map();
      for (const row of rows) {
        const rank = typeof row.rank === "number" ? Math.abs(row.rank) : 1;
        boostByPath.set(String(row.path), 10 + 1 / (1 + rank));
      }
      return boostByPath;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function queryVaultContext({
  vaultDir,
  query,
  limit = 5,
  mode = "all",
  memoryFolder = "记忆",
}) {
  const cleanMemFolder = `${memoryFolder.replace(/\/+$/, "")}/`;
  const rawFiles = walkVaultMarkdown(vaultDir);
  const docs = [];
  let skippedPrivateCount = 0;

  for (const file of rawFiles) {
    if (isPrivateMarkdown(file.relPath, file.content)) {
      skippedPrivateCount += 1;
      continue;
    }
    const isMemory = file.relPath.startsWith(cleanMemFolder);
    if (mode === "memories" && !isMemory) continue;
    if (mode === "notes" && isMemory) continue;

    const fm = parseFrontmatterFields(file.content);
    if (isMemory) {
      const state = (fm.get("state") ?? fm.get("status") ?? "").toLowerCase();
      if (state !== "有效" && state !== "valid" && state !== "approved") continue;
    }

    const title = fm.get("title") || path.basename(file.relPath, ".md");
    const body = stripFrontmatterAndAiSubtrees(file.content);
    docs.push({
      path: file.relPath,
      kind: isMemory ? "memory" : "note",
      title,
      type: fm.get("type") || undefined,
      project: fm.get("project") || undefined,
      source: fm.get("source") || undefined,
      date: fm.get("date") || undefined,
      body,
    });
  }

  const ftsBoost = await scoreWithOptionalSqliteFts5(docs, query);
  const ranked = docs
    .map((doc) => {
      const base = scorePureTrigram(query, doc.title, doc.body);
      const boost = ftsBoost?.get(doc.path) ?? 0;
      const score = Number((base + boost).toFixed(3));
      return {
        path: doc.path,
        kind: doc.kind,
        title: doc.title,
        ...(doc.type ? { type: doc.type } : {}),
        ...(doc.project ? { project: doc.project } : {}),
        ...(doc.source ? { source: doc.source } : {}),
        ...(doc.date ? { date: doc.date } : {}),
        excerpt: doc.body.slice(0, 320),
        score,
      };
    })
    .filter((item) => item.score > 0 || !query.trim())
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, Math.max(1, Math.min(50, limit)));

  return {
    vaultDir,
    query,
    mode,
    indexedCount: docs.length,
    skippedPrivateCount,
    engine: ftsBoost ? "sqlite-fts5-trigram" : "js-trigram",
    results: ranked,
  };
}

function parseCliArgs(argv) {
  const args = {
    vaultDir: process.cwd(),
    query: "",
    limit: 5,
    mode: "all",
    memoryFolder: "记忆",
    json: false,
    mcp: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--vault" && argv[i + 1]) args.vaultDir = path.resolve(argv[++i]);
    else if (flag === "--query" && argv[i + 1]) args.query = argv[++i];
    else if (flag === "--limit" && argv[i + 1]) args.limit = Number.parseInt(argv[++i], 10) || 5;
    else if (flag === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (flag === "--memory-folder" && argv[i + 1]) args.memoryFolder = argv[++i];
    else if (flag === "--json") args.json = true;
    else if (flag === "--mcp") args.mcp = true;
  }
  return args;
}

function runMcpStdioServer(vaultDir, memoryFolder) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const writeMsg = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const id = req.id;
    const method = req.method;

    if (method === "initialize") {
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "spiral-day-context-layer", version: "1.0.0" },
        },
      });
      return;
    }

    if (method === "tools/list") {
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "search_memories",
              description: "Search approved (有效) Spiral Day memories in the local Obsidian vault (excludes private notes).",
              inputSchema: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  limit: { type: "number" },
                },
                required: ["query"],
              },
            },
            {
              name: "search_notes",
              description: "Search public Markdown notes in the local Obsidian vault (excludes private notes and AI auto-logs).",
              inputSchema: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  limit: { type: "number" },
                },
                required: ["query"],
              },
            },
          ],
        },
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = req.params?.name;
      const toolArgs = req.params?.arguments ?? {};
      const query = typeof toolArgs.query === "string" ? toolArgs.query : "";
      const limit = typeof toolArgs.limit === "number" ? toolArgs.limit : 5;
      if (toolName === "search_memories" || toolName === "search_notes") {
        const res = await queryVaultContext({
          vaultDir,
          query,
          limit,
          mode: toolName === "search_memories" ? "memories" : "notes",
          memoryFolder,
        });
        writeMsg({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          },
        });
        return;
      }
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${String(toolName)}` },
      });
      return;
    }

    if (id !== undefined) {
      writeMsg({ jsonrpc: "2.0", id, result: {} });
    }
  });
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.mcp) {
    runMcpStdioServer(args.vaultDir, args.memoryFolder);
    return;
  }
  const output = await queryVaultContext({
    vaultDir: args.vaultDir,
    query: args.query,
    limit: args.limit,
    mode: args.mode,
    memoryFolder: args.memoryFolder,
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `Spiral Day Context Layer (${output.engine}) · indexed ${output.indexedCount} · skipped private ${output.skippedPrivateCount}\n`,
  );
  for (const item of output.results) {
    process.stdout.write(`- [${item.kind}] ${item.title} (${item.path}) [score=${item.score}]\n  ${item.excerpt.replace(/\n/g, " ")}\n`);
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
