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
 * Local-only, zero external dependencies, hard-excludes `private: true`, `#private`,
 * `Agent Deck/派发/`, `Agent Deck/长回复/`, and AI auto-log subtrees.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([".obsidian", ".git", ".trash", "node_modules", ".stfolder"]);
const EXCLUDED_VAULT_PREFIXES = ["agent deck/派发/", "agent deck/长回复/"];
const AI_CHILD_MARKER_RE =
  /^[ \t]*[-+*][ \t]+(?:🤖|🔗|⏱|❓|✍️|⬆️|…[ \t]+已折叠|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t])/;
const PRIVATE_BLOCK_MARKER_RE = /<!--\s*(?:private|spiral-day:private|encrypted)\s*-->|%%[ \t]*private[ \t]*%%/i;
const PRIVATE_TAG_RE = /(?:^|[\s,(（])#private(?:\/[^\s,.)），。；;]+)?(?=$|[\s,.)），。；;])/i;
const MIN_FUZZY_TRIGRAM_OVERLAP_RATIO = 0.25;

/**
 * In-memory per-(vaultDir, memoryFolder) corpus cache keyed by relative path with `{ mtimeMs, size }`,
 * paired with a persistent incremental `:memory:` SQLite FTS5 trigram index and precomputed JS trigrams.
 * Long-lived `--mcp` stdio sessions only re-read and incrementally re-index changed files.
 */
const corpusCacheByKey = new Map();
let cachedSqliteModulePromise;

function closeCacheStateDb(state) {
  if (state?.ftsDb) {
    try {
      state.ftsDb.close();
    } catch {
      // ignore close errors during teardown
    }
    state.ftsDb = null;
    state.ftsStmtDelete = null;
    state.ftsStmtInsert = null;
    state.ftsStmtQueryAll = null;
    state.ftsStmtQueryKind = null;
    state.ftsInitialized = false;
    state.ftsIndexedPaths.clear();
  }
}

export function clearContextLayerCache() {
  for (const state of corpusCacheByKey.values()) {
    closeCacheStateDb(state);
  }
  corpusCacheByKey.clear();
}

process.once("beforeExit", () => {
  clearContextLayerCache();
});

function isExcludedAutoArtifact(relPath) {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
  return EXCLUDED_VAULT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function findClosedFenceLineRanges(lines, startLine) {
  const ranges = [];
  for (let i = startLine; i < lines.length; i += 1) {
    const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!openMatch) continue;
    const fenceChar = openMatch[1][0];
    const fenceLen = openMatch[1].length;
    if (fenceChar === "`" && (openMatch[2] ?? "").includes("`")) continue;
    let closeLine = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(lines[j]);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        closeLine = j;
        break;
      }
    }
    if (closeLine >= 0) {
      ranges.push([i, closeLine]);
      i = closeLine;
    }
  }
  return ranges;
}

function isLineInRanges(lineIndex, ranges) {
  for (const [start, end] of ranges) {
    if (lineIndex >= start && lineIndex <= end) return true;
  }
  return false;
}

function inlineYamlTagsHasPrivate(rawValue) {
  const withoutComment = rawValue.replace(/[ \t]+#.*$/, "").trim();
  if (!withoutComment) return false;
  const inner =
    withoutComment.startsWith("[") && withoutComment.endsWith("]")
      ? withoutComment.slice(1, -1)
      : withoutComment;
  return inner
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
    .some((token) => /^#?private(?:\/.+)?$/i.test(token));
}

function isPrivateMarkdown(relPath, content) {
  if (/(?:^|\/)private\//i.test(relPath)) return true;
  if (PRIVATE_BLOCK_MARKER_RE.test(content)) return true;

  const lines = content.split(/\r?\n/);
  let bodyStart = 0;
  if (lines[0]?.replace(/^\uFEFF/, "") === "---") {
    let inTagsList = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line === "---" || line === "...") {
        bodyStart = i + 1;
        break;
      }
      if (/^[ \t]*private[ \t]*:[ \t]*(?:true|"true"|'true')(?=[ \t]*(?:#.*)?$)/i.test(line)) return true;
      const trimmed = line.trim();
      if (!inTagsList) {
        const inlineMatch = /^tags?[ \t]*:[ \t]*(.*)$/i.exec(trimmed);
        if (inlineMatch) {
          const rest = (inlineMatch[1] ?? "").trim();
          if (rest === "" || rest.startsWith("#")) {
            inTagsList = true;
          } else if (inlineYamlTagsHasPrivate(rest)) {
            return true;
          }
        }
      } else if (/^[ \t]*-[ \t]+/.test(line)) {
        const item = trimmed
          .replace(/^-[ \t]+/, "")
          .replace(/[ \t]+#.*$/, "")
          .replace(/^["']|["']$/g, "")
          .trim();
        if (/^#?private(?:\/.+)?$/i.test(item)) return true;
      } else if (trimmed.length > 0 && !trimmed.startsWith("#")) {
        inTagsList = false;
        const inlineMatch = /^tags?[ \t]*:[ \t]*(.*)$/i.exec(trimmed);
        if (inlineMatch?.[1] && inlineYamlTagsHasPrivate(inlineMatch[1])) return true;
      }
    }
  }

  // Only skip CLOSED code fences so an unclosed backtick fence cannot mask `#private`
  const closedFences = findClosedFenceLineRanges(lines, bodyStart);
  for (let i = bodyStart; i < lines.length; i += 1) {
    if (isLineInRanges(i, closedFences)) continue;
    const withoutCode = lines[i].replace(/`[^`]*`/g, " ");
    if (PRIVATE_TAG_RE.test(withoutCode)) return true;
  }
  return false;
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
    if (AI_CHILD_MARKER_RE.test(line)) {
      skipIndent = indent;
      continue;
    }
    if (indent > 0 && line.includes("agent-deck://")) {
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

function walkVaultMarkdownStats(vaultDir, currentDir = vaultDir, results = [], visitedDirs = new Set()) {
  if (visitedDirs.size === 0) {
    try {
      const rootStat = statSync(currentDir);
      visitedDirs.add(`${rootStat.dev}:${rootStat.ino}`);
    } catch {
      return results;
    }
  }
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    let resolvedStat = null;
    if (entry.isSymbolicLink()) {
      try {
        resolvedStat = statSync(full);
        isDir = resolvedStat.isDirectory();
        isFile = resolvedStat.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      try {
        const dirStat = resolvedStat ?? statSync(full);
        const dirKey = `${dirStat.dev}:${dirStat.ino}`;
        if (visitedDirs.has(dirKey)) continue;
        visitedDirs.add(dirKey);
      } catch {
        continue;
      }
      walkVaultMarkdownStats(vaultDir, full, results, visitedDirs);
    } else if (isFile && entry.name.toLowerCase().endsWith(".md")) {
      const relPath = path.relative(vaultDir, full).replaceAll("\\", "/");
      if (isExcludedAutoArtifact(relPath)) continue;
      try {
        const st = resolvedStat ?? statSync(full);
        if (st.size > 2 * 1024 * 1024) continue;
        results.push({ relPath, full, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // skip unreadable file
      }
    }
  }
  return results;
}

function getOrCreateCacheState(vaultDir, memoryFolder) {
  const cacheKey = `${path.resolve(vaultDir)}::${memoryFolder}`;
  let state = corpusCacheByKey.get(cacheKey);
  if (!state) {
    state = {
      entries: new Map(),
      ftsDb: null,
      ftsAvailable: null,
      ftsInitialized: false,
      ftsStmtDelete: null,
      ftsStmtInsert: null,
      ftsStmtQueryAll: null,
      ftsStmtQueryKind: null,
      ftsIndexedPaths: new Set(),
    };
    corpusCacheByKey.set(cacheKey, state);
  }
  return state;
}

function isIndexableEntry(entry) {
  return Boolean(entry && !entry.isPrivate && (!entry.isMemory || entry.validMemory) && entry.doc);
}

function loadCachedVaultEntries(vaultDir, memoryFolder) {
  const state = getOrCreateCacheState(vaultDir, memoryFolder);
  const entryMap = state.entries;

  const cleanMemFolder = `${memoryFolder.replace(/\/+$/, "")}/`;
  const scanned = walkVaultMarkdownStats(vaultDir);
  const activePaths = new Set();
  const addedOrModifiedPaths = [];
  const removedPaths = [];
  let diskReads = 0;
  let cacheHits = 0;

  for (const item of scanned) {
    activePaths.add(item.relPath);
    const cached = entryMap.get(item.relPath);
    if (cached && cached.mtimeMs === item.mtimeMs && cached.size === item.size) {
      cacheHits += 1;
      continue;
    }

    let content;
    try {
      content = readFileSync(item.full, "utf8");
      diskReads += 1;
    } catch {
      continue;
    }

    addedOrModifiedPaths.push(item.relPath);
    const isPrivate = isPrivateMarkdown(item.relPath, content);
    const isMemory = item.relPath.startsWith(cleanMemFolder);
    if (isPrivate) {
      entryMap.set(item.relPath, {
        mtimeMs: item.mtimeMs,
        size: item.size,
        isPrivate: true,
        isMemory,
        validMemory: false,
        doc: null,
      });
      continue;
    }

    const fm = parseFrontmatterFields(content);
    let validMemory = true;
    if (isMemory) {
      const stateVal = (fm.get("state") ?? fm.get("status") ?? "").toLowerCase();
      validMemory = stateVal === "有效" || stateVal === "valid" || stateVal === "approved";
    }
    const title = fm.get("title") || path.basename(item.relPath, ".md");
    const body = stripFrontmatterAndAiSubtrees(content);
    const titleLower = title.toLowerCase();
    const hayLower = `${titleLower}\n${body.toLowerCase()}`;
    const trigrams = buildTrigrams(hayLower.slice(0, 8000));
    entryMap.set(item.relPath, {
      mtimeMs: item.mtimeMs,
      size: item.size,
      isPrivate: false,
      isMemory,
      validMemory,
      doc: {
        path: item.relPath,
        kind: isMemory ? "memory" : "note",
        title,
        titleLower,
        hayLower,
        trigrams,
        type: fm.get("type") || undefined,
        project: fm.get("project") || undefined,
        source: fm.get("source") || undefined,
        date: fm.get("date") || undefined,
        body,
      },
    });
  }

  // Prune deleted files from cache
  for (const key of [...entryMap.keys()]) {
    if (!activePaths.has(key)) {
      entryMap.delete(key);
      removedPaths.push(key);
    }
  }

  return {
    state,
    entries: [...entryMap.values()],
    addedOrModifiedPaths,
    removedPaths,
    diskReads,
    cacheHits,
  };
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

function prepareQueryFeatures(query) {
  const qLower = query.toLowerCase().trim();
  const tokens = qLower
    ? qLower.split(/[\s,.;:!?/\\()[\]{}，。；：！？]+/).filter((t) => t.length >= 2)
    : [];
  const qGrams = qLower ? buildTrigrams(qLower) : new Set();
  return { qLower, tokens, qGrams };
}

function scorePureTrigram(queryFeatures, doc) {
  const { qLower, tokens, qGrams } = queryFeatures;
  if (!qLower) return 1;
  const titleLower = doc.titleLower;
  const hay = doc.hayLower;

  let score = 0;
  let hasDirectHit = false;
  if (titleLower.includes(qLower)) {
    score += 20;
    hasDirectHit = true;
  }
  if (hay.includes(qLower)) {
    score += 10;
    hasDirectHit = true;
  }

  for (const tok of tokens) {
    if (titleLower.includes(tok)) {
      score += 4;
      hasDirectHit = true;
    } else if (hay.includes(tok)) {
      score += 2;
      hasDirectHit = true;
    }
  }

  if (qGrams.size > 0) {
    const hayGrams = doc.trigrams;
    let overlap = 0;
    for (const g of qGrams) {
      if (hayGrams.has(g)) overlap += 1;
    }
    const ratio = overlap / qGrams.size;
    if (hasDirectHit || qGrams.size < 3 || ratio >= MIN_FUZZY_TRIGRAM_OVERLAP_RATIO) {
      score += ratio * 15;
    }
  }

  return Number(score.toFixed(3));
}

async function loadOptionalSqliteModule() {
  if (!cachedSqliteModulePromise) {
    cachedSqliteModulePromise = import("node:sqlite").catch(() => null);
  }
  return cachedSqliteModulePromise;
}

async function syncAndQuerySqliteFts5(state, addedOrModifiedPaths, removedPaths, mode, query) {
  let ftsInserts = 0;
  let ftsDeletes = 0;
  let ftsRebuilds = 0;

  if (state.ftsAvailable === false) {
    return { boostByPath: null, ftsInserts, ftsDeletes, ftsRebuilds };
  }

  try {
    if (!state.ftsInitialized) {
      const sqliteMod = await loadOptionalSqliteModule();
      if (!sqliteMod?.DatabaseSync) {
        state.ftsAvailable = false;
        return { boostByPath: null, ftsInserts, ftsDeletes, ftsRebuilds };
      }
      const db = new sqliteMod.DatabaseSync(":memory:");
      db.exec(
        "CREATE VIRTUAL TABLE docs USING fts5(path UNINDEXED, kind UNINDEXED, title, body, tokenize='trigram');",
      );
      state.ftsDb = db;
      state.ftsAvailable = true;
      state.ftsStmtDelete = db.prepare("DELETE FROM docs WHERE path = ?");
      state.ftsStmtInsert = db.prepare("INSERT INTO docs (path, kind, title, body) VALUES (?, ?, ?, ?)");
      state.ftsStmtQueryAll = db.prepare(
        "SELECT path, bm25(docs) AS rank FROM docs WHERE docs MATCH ? ORDER BY rank LIMIT 50",
      );
      state.ftsStmtQueryKind = db.prepare(
        "SELECT path, bm25(docs) AS rank FROM docs WHERE docs MATCH ? AND kind = ? ORDER BY rank LIMIT 50",
      );
      for (const [relPath, entry] of state.entries.entries()) {
        if (!isIndexableEntry(entry)) continue;
        state.ftsStmtInsert.run(entry.doc.path, entry.doc.kind, entry.doc.title, entry.doc.body);
        state.ftsIndexedPaths.add(relPath);
        ftsInserts += 1;
      }
      state.ftsInitialized = true;
      ftsRebuilds = 1;
    } else {
      for (const relPath of removedPaths) {
        if (state.ftsIndexedPaths.has(relPath)) {
          state.ftsStmtDelete.run(relPath);
          state.ftsIndexedPaths.delete(relPath);
          ftsDeletes += 1;
        }
      }
      for (const relPath of addedOrModifiedPaths) {
        if (state.ftsIndexedPaths.has(relPath)) {
          state.ftsStmtDelete.run(relPath);
          state.ftsIndexedPaths.delete(relPath);
          ftsDeletes += 1;
        }
        const entry = state.entries.get(relPath);
        if (isIndexableEntry(entry)) {
          state.ftsStmtInsert.run(entry.doc.path, entry.doc.kind, entry.doc.title, entry.doc.body);
          state.ftsIndexedPaths.add(relPath);
          ftsInserts += 1;
        }
      }
    }

    if (!query.trim() || state.ftsIndexedPaths.size === 0) {
      return { boostByPath: new Map(), ftsInserts, ftsDeletes, ftsRebuilds };
    }

    const q = `"${query.replaceAll('"', '""')}"`;
    const rows =
      mode === "memories"
        ? state.ftsStmtQueryKind.all(q, "memory")
        : mode === "notes"
          ? state.ftsStmtQueryKind.all(q, "note")
          : state.ftsStmtQueryAll.all(q);

    const boostByPath = new Map();
    for (const row of rows) {
      const rank = typeof row.rank === "number" ? Math.abs(row.rank) : 1;
      boostByPath.set(String(row.path), 10 + 1 / (1 + rank));
    }
    return { boostByPath, ftsInserts, ftsDeletes, ftsRebuilds };
  } catch {
    closeCacheStateDb(state);
    state.ftsAvailable = false;
    return { boostByPath: null, ftsInserts: 0, ftsDeletes: 0, ftsRebuilds: 0 };
  }
}

export async function queryVaultContext({
  vaultDir,
  query,
  limit = 5,
  mode = "all",
  memoryFolder = "记忆",
}) {
  const { state, entries, addedOrModifiedPaths, removedPaths, diskReads, cacheHits } =
    loadCachedVaultEntries(vaultDir, memoryFolder);
  const docs = [];
  let skippedPrivateCount = 0;

  for (const entry of entries) {
    if (entry.isPrivate) {
      skippedPrivateCount += 1;
      continue;
    }
    if (mode === "memories" && !entry.isMemory) continue;
    if (mode === "notes" && entry.isMemory) continue;
    if (entry.isMemory && !entry.validMemory) continue;
    if (entry.doc) docs.push(entry.doc);
  }

  const fts = await syncAndQuerySqliteFts5(state, addedOrModifiedPaths, removedPaths, mode, query);
  const queryFeatures = prepareQueryFeatures(query);
  const ranked = docs
    .map((doc) => {
      const base = scorePureTrigram(queryFeatures, doc);
      const boost = fts.boostByPath?.get(doc.path) ?? 0;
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
    diskReads,
    cacheHits,
    stats: {
      diskReads,
      cacheHits,
      ftsInserts: fts.ftsInserts,
      ftsDeletes: fts.ftsDeletes,
      ftsRebuilds: fts.ftsRebuilds,
    },
    engine: fts.boostByPath ? "sqlite-fts5-trigram" : "js-trigram",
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
  let pending = Promise.resolve();
  const shutdown = (exitCode) => {
    void pending.finally(() => {
      clearContextLayerCache();
      rl.close();
      if (typeof exitCode === "number") process.exit(exitCode);
    });
  };
  process.once("SIGINT", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));
  rl.on("close", () => {
    void pending.finally(() => clearContextLayerCache());
  });
  const writeMsg = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const handleLine = async (line) => {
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
  };

  rl.on("line", (line) => {
    pending = pending.then(() => handleLine(line)).catch(() => undefined);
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
  clearContextLayerCache();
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
