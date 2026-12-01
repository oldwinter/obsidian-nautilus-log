# ADR: Agent Deck Desktop Host Boundary

- Status: Accepted
- Date: 2026-12-01
- Scope: Wave 2+ Agent Deck local collector engine (`src/agent-deck/host/desktop-bridge.ts`)

## Context

Spiral Day v1 operates strictly against the Obsidian Vault API (`obsidian` + CodeMirror externals) and prohibits all direct Node runtime imports anywhere in `src/`.

To deliver the Multi-Agent Journal Workflow (`M03`, `M08`, `M10`, `M19`), Agent Deck must passively observe local AI coding agent session stores written outside the Obsidian vault (for example `~/.claude/projects/**/*.jsonl`, `~/.codex/sessions/**/*.jsonl`, `~/.gemini/antigravity/brain/*`, `~/.local/share/opencode/opencode.db`, and user-configured local/SSH ACP CLIs) without introducing any remote service, cloud relay, or telemetry.

Allowing arbitrary Node imports across the entire codebase would weaken Spiral Day's local-only security posture and make mobile fallback or offline testing fragile.

## Decision

1. **Single Scoped Bridge Module**:
   Only `src/agent-deck/host/desktop-bridge.ts` is permitted to import local non-network Node built-ins:
   - `node:fs`
   - `node:fs/promises`
   - `node:path`
   - `node:os`
   - `node:child_process`
   - `node:sqlite` (dynamically imported inside `querySqliteReadOnly` with graceful fallback when unavailable on older Electron/Node runtimes)
   - `node:zlib` (dynamically imported inside `readZstdText` for local `.zstd` session transcripts such as DeepSeek Harness, with graceful fallback)

2. **Build-Time Enforcement**:
   `esbuild.config.mjs` inspects `metafile.inputs` per source file during `validateRuntimeImports()` and fails the build if:
   - Any file other than `src/agent-deck/host/desktop-bridge.ts` imports any `node:*` module.
   - Any file — including `src/agent-deck/host/desktop-bridge.ts` — imports any network or host-escape module (`http`, `https`, `net`, `dgram`, `tls`, `dns`, `node:http`, `node:https`, `node:net`, `electron`, etc.).
   - Any production file or final bundle contains network or telemetry APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `analytics`, `telemetry`).

3. **Zero-Side-Effect Plugin Load & Safe Execution**:
   - `desktop-bridge.ts` performs zero file-system, SQLite, or child-process I/O at module import time or inside `Plugin.onload()`.
   - All SQLite access is strictly read-only (`{ readOnly: true }`).
   - All child-process execution (`spawnLocal`) disables shell interpolation (`shell: false`), applies bounded timeouts, and caps output buffers.
   - Every collector, runtime service, and UI surface depends only on the abstract `LocalHostPort` interface (`src/agent-deck/host/host-port.ts`), enabling deterministic offline tests via `MemoryHostPort` and zero-throw non-desktop behavior via `MobileNoopHostPort`.

## Consequences

- Desktop Obsidian gains zero-config local observability across 19+ AI agent CLIs and custom ACP providers with zero network requests and zero external npm dependencies.
- All v1 safety invariants (explicit vault writes through `BlockWriteQueue`, 10x zero-leak lifecycle, deterministic dual build, and zero network/telemetry guarantees) remain enforced automatically by CI and `npm run verify`.
