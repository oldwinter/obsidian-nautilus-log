# Spiral Day v2 ("Nautilus Spiral × Agent Deck") Architecture & Gap Analysis

> **Baseline Commit**: `d54df655933f1b89397bab1dac0c16aac9190eca` (`main`, Spiral Day `0.1.0`)
> **Target Feature Branch**: `feat/agent-workflow-v2`
> **Source PRD**: [PRD-多Agent日志工作流完整拆解与产品需求文档.md](./PRD-多Agent日志工作流完整拆解与产品需求文档.md) · [Standalone HTML](./PRD-多Agent日志工作流完整拆解与产品需求文档.html)
> **Canonical v1 Contracts**: [CONTEXT.md](../../CONTEXT.md) · [Implementation Dossier](../implementation-dossier.md) · [Architecture Decision](../decisions/plugin-architecture-and-state-ownership.md) · [Grammar v1 Decision](../decisions/markdown-grammar-and-plan-item-identity.md) · [Write Safety Decision](../decisions/timing-write-safety-conflict-handling-and-recovery.md)
> **Date**: 2026-12-01

---

## 1. Executive Summary & Baseline Audit

`oldwinter/obsidian-nautilus-log` (**Spiral Day**, plugin ID `spiral-day`, `0.1.0`) is a clean-room, strictly typed, local-only Obsidian desktop plugin implementing the Roam Nautilus Log v1.0.2 planning, spiral visualization, CLOCK/POMO execution, and Review workflow.

### 1.1 Repository & Toolchain Inventory

| Dimension | Audited Baseline Fact |
|---|---|
| Product ID / Display Name | `spiral-day` / `Spiral Day` (`manifest.json`, `minAppVersion: "1.7.7"`, `isDesktopOnly: true`) |
| Compiler & Tooling | TypeScript `7.0.2` (`strict`, `noImplicitOverride`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `isolatedModules`), `esbuild 0.28.2`, `obsidian 1.13.1`, `@types/node 24.13.6` |
| Runtime Dependencies | **0 production dependencies** (`package.json` forbids `dependencies`, `optionalDependencies`, `bundledDependencies`). `@codemirror/state` and `@codemirror/view` are installed transitively via `obsidian` and already externalized in `esbuild.config.mjs`. |
| Engine Target / Verified Runtime | Target `node 24.20.0` / `npm 12.0.2` (`.node-version`); verified green on host `node v26.12.0` / `npm 12.2.3`. |
| Production Source Footprint | **95 TypeScript files** (`30,279` LOC) + **5 CSS files** (`1,876` LOC) = `100` production inputs |
| Test Footprint | **77 test files** across 13 focused test suites + release gate suite + browser visual harnesses |
| GitHub State (`2026-12-01`) | **0 open issues**, **10 open PRs** (`#147`–`#152`, `#156`, `#157`, `#161`, `#163`, mostly incremental `happy-hour/*` Execution/Review polish + `#156` E2E verify skill). |

#### Production Codebase Map by Layer

| Layer | Directory / File | Files | LOC | Core Responsibility Today |
|---|---|---:|---:|---|
| Pure Domain Core | `src/core/` | 12 | 2,122 | Grammar v1 token parser, greedy scheduler, capacity, day/playback projection, CLOCK/POMO pure decisions, Review actual/variance projections. Zero Obsidian/DOM/Node imports. |
| Markdown Workspace | `src/workspace/` | 17 | 10,962 | Daily Note path resolver, `<!-- nautilus-log:plan/v1 -->` region scanner, UTF-16 span & inline projection, vault-wide block-ID & CLOCK safety index, LOGBOOK/CLOCK parser & serializer, semantic CAS atomic committer (`Editor.transaction` / `Vault.process`). |
| Vault Runtime | `src/runtime/` | 16 | 5,955 | Validated `data.json` store (`schemaVersion: 1`), `NautilusProjectionRuntime` (LRU cache, debounce, generation cancellation), `ExecutionApplication` + FIFO `MutationQueue`, `PomoController`, `TimeContinuity`, `ReviewCoordinator`. |
| Obsidian Adapters | `src/adapters/` | 19 | 2,003 | `SpiralDayPlannerView` (`ItemView`), `SpiralDayActiveTaskView` (singleton right leaf), `SpiralDaySettingTab`, command registry, editor context menu, `ObsidianSourceNavigator` (authoritative ID jump + 1.2s flash), primary-plan inserter. |
| UI Renderers | `src/ui/` | 20 | 6,010 | SVG Archimedean spiral (`geometry.ts`, `spiral.ts`), 6s `requestAnimationFrame` playback (`playback.ts`), responsive 520/521px layout, Execution Timing/Plan/Review/ActiveTask DOM views, first-run onboarding. |
| Localization | `src/i18n/` | 10 | 1,177 | Typed equal-key resolver (`en` & `zh-CN`) across `shared`, `planner`, `execution`, `review` namespaces. |
| Composition Root | `src/main.ts` | 1 | 1,074 | Wires vault access, runtimes, views, ribbon icons, commands, editor menu, settings, and clean unload. |
| Styles | `styles/` | 5 | 1,876 | `planner.css`, `theme.css`, `execution.css`, `review.css`, `a11y.css` (auto-concatenated deterministically into root `styles.css`). |

### 1.2 Clean Green Baseline Verification (`d54df655`)

All four repository verification gates passed with **zero failures and zero skips**:

| Verification Gate | Command | Result | Details |
|---|---|---|---|
| Full Verify Pipeline | `npm run verify` | **PASS** | `clean` + `tsc` (src & tests) + `validate` + `test` (**986 tests pass, 0 fail**) + deterministic dual-build (`main.js`: `484,840 B`, `styles.css`: `53,993 B`) |
| Provenance Check | `npm run validate:provenance` | **PASS** | `2 rows, 0 marked files, 100 production files` |
| Release Gate Suite | `node --test tests/release/*.test.mjs` | **PASS** | **63 tests pass, 0 fail** (`evidence-harness`, `release-gates`, `requirements-contract`) |
| Planning Docs Audit | `node scripts/check-planning-docs.mjs --sha HEAD` | **PASS** | **15/15 offline audit categories pass** (`102` relative markdown links verified) |

### 1.3 Critical Engineering Guardrails & Non-Obvious Constraints Discovered

Waves 1–4 MUST design around these six enforced repository constraints to avoid rework or broken CI:

1. **Runtime Import & Network Policy (`esbuild.config.mjs`, `OBS-LOCAL-001`)**:
   - `esbuild.config.mjs` currently restricts external runtime imports strictly to `obsidian`, `@codemirror/*`, and `@lezer/*`, and scans all source/bundled output for `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `analytics`, `telemetry`, and `electron`.
   - **v2 Solution**: Keep `src/core/**`, `src/ui/**`, `src/editor/**`, and `src/workspace/**` **100% browser-safe with zero Node imports**. Isolate all desktop filesystem/process/SQLite access inside a single narrow **Desktop Host Port** (`src/agent-deck/host/desktop-bridge.ts`) behind `LocalHostPort` (with `MemoryHostPort` for tests and `MobileNoopHostPort` for mobile graceful degradation). In Wave 2, accompany the desktop host bridge with an explicit ADR updating `esbuild.config.mjs` to allow ONLY local non-network Node built-ins (`node:fs`, `node:fs/promises`, `node:path`, `node:os`, `node:child_process`, optional `node:sqlite`) exclusively inside `src/agent-deck/host/**`, while keeping ALL network/telemetry/electron bans strictly enforced. Remote SSH/ACP dispatch runs via local `ssh` CLI invocation through `LocalProcessRunner`, never browser network APIs.
2. **10x Zero-Side-Effect Lifecycle Test (`esbuild.config.mjs`, `OBS-LIFE-001`)**:
   - `npm test` runs 10 consecutive `onload()` / `unload()` cycles in a Node VM sandbox asserting `consoleErrors: 0`, `dom: 0`, `listeners: 0`, `markdownReads: 0`, `markdownWrites: 0`, `network: 0`, `pluginDataWrites: 0`, `registrations: 0`, `timers: 0`.
   - **v2 Solution**: Every new view, CM6 extension, command, DOM listener, and interval MUST register through Obsidian's `Plugin` lifecycle helpers and tear down cleanly in `onunload()`. Passive Agent Deck polling MUST start lazily (e.g. deferred after `workspace.onLayoutReady` or explicit opt-in) with every timer tracked and cleared on `onunload()`, performing zero synchronous vault reads/writes during `onload()`. Any newly imported Obsidian runtime classes (`Modal`, `EditorSuggest`, `Menu`, `Platform`) must be added to `esbuild.config.mjs`'s `foundation-host-stub` and `@codemirror/*` externalized in the lifecycle bundle stub.
3. **Grammar v1 Immutability (`docs/decisions/markdown-grammar-and-plan-item-identity.md`)**:
   - `/v1` regions (`<!-- nautilus-log:plan/v1 -->`) MUST NEVER change semantics silently; all 114 upstream parity tests depend on frozen v1 parsing.
   - **v2 Solution**: Leave `src/core/grammar-v1.ts` and `src/workspace/plan-region.ts` untouched for `/v1`. Introduce additive **Grammar v2 (`src/core/grammar-v2.ts` + `src/workspace/journal-parser.ts`)** supporting `<!-- nautilus-log:plan/v2 -->` AND opt-in **Whole-Note Journal Mode** (parsing 10-state keyword tasks, `[#A/#B/#C]`, `@agent/model/effort`, subtasks, structured AI rounds, `❓/✍️`, `⬆️`, `![[Note#^id]]` mirror refs, and `- ⏱` children), with lossless mapping from v1 items so classic users see zero breakage.
4. **Forbidden Planner Controls Test (`UP-DRF-06`)**:
   - `tests/ui/planner-controls/controls.test.ts` asserts that v1 Planner files contain no `"tidy"` or `"undo"` controls (`FORBIDDEN_LATER_MAIN_PLANNER_CONTROLS`).
   - **v2 Solution**: Keep `M13`'s **Journal Layout Organizer (`整理日志版面`)** and **Archive Completed AI Tasks** inside the **Agent Deck sidebar**, **Command Palette**, and **Journal Organizer** module (`src/core/journal-organizer.ts`, `src/ui/deck/`), never as a `"tidy"`/`"undo"` button inside the v1 Planner toolbar.
5. **Plugin Data Schema v1 Backward Compatibility (`src/runtime/plugin-data.ts`)**:
   - Existing `PluginDataStore` tests assert `DEFAULT_PLUGIN_DATA` reference identity and `schemaVersion: 1` field validation.
   - **v2 Solution**: Keep `src/runtime/plugin-data.ts` backward-compatible for v1 data, and store v2 Agent Deck / Workflow settings in a dedicated validated store section (`src/runtime/v2-settings.ts`, persisted atomically alongside v1 via an additive versioned envelope or secondary settings namespace that defaults cleanly without emitting diagnostics on v1 installs).
6. **Automatic Test Runner Discovery & Planning-Docs Link Manifest**:
   - Every directory under `tests/` containing `*.test.ts` MUST include a `run.mjs` entrypoint (enforced by `esbuild.config.mjs`), and every Markdown addition/edit in the repo MUST regenerate `docs/planning-local-links.json` via `node scripts/generate-planning-local-links.mjs` and pass `node scripts/check-planning-docs.mjs --sha HEAD`.

---

## 2. Complete Gap Analysis: PRD M01 – M19 vs. Current Codebase

| ID | PRD Module | Status | Existing Implementation & Paths | Exact Gaps to Deliver | Backward-Compat & Constraints | Target Wave |
|---|---|---|---|---|---|---|
| **M01** | **Inline Dispatch & Context Composer** (`@agent/model/effort`, paper plane, preview modal, privacy gate) | **Missing** | Editor context menu only handles `clock-in`/`clock-out` (`src/adapters/editor-menu.ts`). No CM6 extensions exist yet. | CM6 `EditorSuggest` for `@agent/model/effort`, line-end paper-plane `WidgetDecoration`, project `[[Note]]` frontmatter `cwd/repo_path` resolver, parent/child context collector, Dreaming Top-K memory injector, `[[技能/...]]` skill loader, `private: true`/`#private` hard filter, Dispatch Preview `Modal` (destination, permission mode `Plan/Auto/Accept edits/Manual`, workspace picker, editable `Agent Deck/派发/<slug>.md` draft), `TODO -> DELEGATED` atomic write + inline progress widget. | Must not mutate notes on hover/open; `@codemirror/state` & `@codemirror/view` already externalized. | **Wave 3** |
| **M02** | **Drag-to-Dispatch & Drag-to-Bind** | **Missing** | None (`src/ui/planner/` has click/keyboard activation only). | Editor line drag handle widget -> Agent Deck agent card drop zone (`松手派给 <Agent>`, `Shift` opens preview modal); reverse drag from Agent Deck session card -> note task line (default nested child bind preserving parent title/estimate; `Alt/Option` 1:1 direct merge; blank-line creates new task). | Must use `^block-id` anchored atomic writes via `BlockWriteQueue`; never overwrite manual estimates. | **Wave 3** |
| **M03** | **External Session Auto-Discovery & Passive Logging** | **Missing** | Only Obsidian vault change watchers exist (`src/main.ts:ObsidianVaultTextAccess`). | Desktop host watcher (`mtime` + byte-offset JSONL/JSON/SQLite incremental cursor), automatic binding match by `^block-id` / `session_id`, unbound session auto-insert into today's Daily Note (`DOING HH:MM ... ^<id>`), non-destructive `- ⏱ HH:MM–HH:MM · 共 Xm` child writeback (with legacy inline setting toggle), manual title & manual progress (`25%`, `1/3`, `一半`) preservation, long-reply attachment offload. | Lazy start after layout ready; zero reads/writes during `onload()`; respects `OBS-SAFE-001` fail-closed re-read before every write. | **Wave 2** |
| **M04** | **Multi-Agent Project Workbench & Squad Orchestrator** | **Missing** | None. | Workbench Modal (project + workspace dir + target note), 5 readiness-aware squad presets (Full-Stack, Debug/Refactor, Research/Docs, Deep Report, Deep Writing) skipping unavailable/rate-limited agents, per-role agent/model overrides, Steward agent auto-summary + max 2 follow-up rounds + 15m stall check-in, AI Copilot JSON decomposition (with JSON repair retry) + zero-LLM template split, same-batch file-conflict precheck & `Batch 1/2/3` staggering, upstream summary handoff, quota/provider failover re-dispatch, one-click write & concurrent launch. | Pure batch/conflict/preset logic in `src/core/squad-planner.ts` fully unit-testable without live LLMs. | **Wave 3** |
| **M05** | **CM6 In-Place Fractal Kanban Board** | **Missing** | None. | CM6 `ViewPlugin` / `StateField` detecting parent tasks with >=2 direct subtasks -> renders `看板 N` badge at line end; click expands in-place CM6 block widget with 4 swimlanes (`TODO` / `DOING+DELEGATED` / `待确认` / `DONE+CANCELLED`), progress bar, group-by status/agent, quick-add child bar, drag-card-across-lanes atomic status writeback, pin/batch badges (`B1/B2`), Reading View post-processor read-only board, and **Mirror Cards** (`![[Note#^id]]` with `镜像` badge + bidirectional source-note writeback). | View toggle is purely visual state (zero Markdown mutation); drag status updates go through `BlockWriteQueue`. | **Wave 3** |
| **M06** | **12h Spiral + Mainline `[#A]` + Pomodoro Reservation Rail** | **Partially Implemented** | Archimedean SVG spiral (`src/ui/planner/geometry.ts`, `spiral.ts`), greedy scheduler (`src/core/scheduler.ts`), capacity (`src/core/capacity.ts`), basic elapsed POMO (`src/runtime/execution/pomo.ts`), `SpiralDayPlannerView` (`src/adapters/planner-view.ts`). | 1) `[#A/#B/#C]` mainline priority badges (max 3 `[#A]`, fuzzy input normalization `todo a`, priority-first scheduling in v2 mode); 2) day-cutoff presets (early/normal/night-owl, custom cutoff e.g. `04:00`); 3) **Outer-Rim Pomodoro Reservation Rail**: `🍅 [15m][25m][自定义][▶]` bar + context menu, solid elapsed arc + dashed reserved arc + hollow end dot (never displaces inner task schedule), countdown strip, `- ⏱ HH:MM–HH:MM · 共 Xm` writeback on finish/stop >=1m, optional WebAudio chime; 4) AI collaboration summary row (`🤖 协作 XhYm · 🛢 N.NM tok`); 5) Grouped lower lists + 7-day estimate bias (`偏差 +Xm`). | Preserve 100% of v1 geometry/capacity/responsive 519/520/521px parity tests; v2 rail & `[#A]` layer cleanly on top. | **Wave 1** |
| **M07** | **Reply Inbox & Inline Q&A Continuation** | **Missing** | None. | Blocked/question state detector (`NEEDOK?` + `✋`), automatic `❓ <question> ^<q-id>` child writeback, quick option pill extractor (e.g. `A 还是 B？` -> `[PDF]` `[HTML]`), Agent Deck Reply Inbox panel (`M 个等你`, `[原文]`, quick pills, free input, `[先记下回答]` / `[发回并续跑]`), CM6 in-note watcher detecting manual `✍️ 答: <text>` on line blur -> routes reply to agent session & transitions `NEEDOK? -> DOING`. | Preserves `❓` + `✍️ 答:` in Markdown as durable decision audit trail. | **Wave 3** |
| **M08** | **Structured Multi-Round AI Auto-Record & Multi-Session Merge** | **Missing** | Only `LOGBOOK::` / `CLOCK:` child lines exist (`src/workspace/logbook-clock.ts`). | Standard child round writer (`① **任务**：...；**结论**：...` + agent icon + 3 verbosity levels `简洁/标准/详细`), smart collapse widget (`> 记录 N 大纲▾` showing latest + `📌` pinned rounds), multi-session telemetry aggregator: interval-union deduplicated active duration + merged token count + purple 5-cylinder token gauge with hover breakdown tooltip. | Pure interval-union & token aggregation in `src/core/metrics.ts`; never collides with `LOGBOOK::` drawers. | **Wave 2** |
| **M09** | **Per-Block Four-View Switcher & Right-Click Pin / Re-Delegate** | **Missing** | None. | Per-block toolbar switcher (`大纲▾` / `表格▾` / `卡片▾` / `时间线▾`) rendered purely in CM6/Reading View (view preferences in local UI state, **zero Markdown rewrite**), 4 full renderers (Outline, Table, 2-col Cards, Vertical Timeline), export to `PDF / HTML / Markdown / JSON / CSV`, and unified right-click menu (`📌 Pin 为关键记录`, `✈️ 委派并选择模型 ▸`, `⊞ 切换视图`, `↗ 打开对应会话`). | Strict Single-Source-of-Truth invariant: switching views never edits `.md` bytes. | **Wave 3** |
| **M10** | **Agent Deck Sidebar (3 Views) + 19+ Built-in Collectors + Custom ACP + Container Dedup** | **Missing** | Only `SpiralDayActiveTaskView` exists in right sidebar (`src/adapters/active-task-view.ts`). | New `AgentDeckView` (`ItemView` in right sidebar): global search, 3 quick actions (`整理日志版面`, `归档已完成`, `跳到正在做`), Today KPI card (+7-day delta & 24h concurrency sparkline), `现在` 3-view switcher (`按项目` / `按状态` / `列表`) with indented subagents, 2-col Agent Matrix (star up to 2 primary agents for full history). **19+ built-in adapters** (Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode, Hermes, Grok Bot, T3 Code, Muse, DeepSeek Harness, MiniMax Code, QwenWork, Qoder, WorkBuddy, Kimi Code, Doubao Work, TeleAgent, Cindy + Orca/Trae optional) + **Custom ACP CLI** + deterministic **Container Deduplication** (`session_uuid` / `cwd` + time overlap + first-prompt fingerprint). | `node:sqlite` zero-native-dep read-only access with graceful CLI/skip fallback; mobile hides desktop scanners cleanly. | **Wave 2** |
| **M11** | **Three-Pane Bidirectional Live Sync** | **Partially Implemented** | Daily Note <-> Planner & Execution refresh via `NautilusProjectionRuntime` (150ms editor / 250ms vault debounce); `ObsidianSourceNavigator` opens & flashes line (`src/adapters/source-navigation.ts`). | `TriPaneCoordinator` unifying Spiral (left) <-> Daily Note (center) <-> Agent Deck (right): `<150ms` state/duration propagation across all 3 panes, click session in Deck or double-click arc in Spiral -> scrolls & pulse-highlights exact Markdown line (`line-highlighter.ts` CM6 effect), active-line selection sync. | Keep existing `NautilusProjectionRuntime` generation/cancellation semantics intact. | **Wave 3** |
| **M12** | **Spiral Semantic Colors, Multi-Agent Inner Tracks & Double-Click Jump** | **Partially Implemented** | 4 tones (`event`, `task`, `urgent`, `completed`), tooltip, single-click progress advance (`src/ui/planner/spiral.ts`, `view.ts`, `styles/planner.css`). | Add full semantic color palette (`DONE` green, `TOREVIEW` teal, `PAUSED` amber, `DOING/DELEGATED` coral, `NEEDOK?` pulse amber-orange), concentric multi-lane **Inner-Ring AI Collaboration Tracks** (greedy lane packing so concurrent agents never overlap), hover info bar (`HH:MM–HH:MM · Xm <Agent> <Title> [详情]`), double-click arc/track -> `ObsidianSourceNavigator` jump to exact line, `[详情]` -> focuses session in Agent Deck. | Preserve high-contrast & `forced-colors` CSS accessibility rules (`styles/theme.css`, `styles/a11y.css`). | **Wave 1** |
| **M13** | **Confirm Review, Layout Organizer & Archive Completed** | **Partially Implemented** | `complete` command (`src/core/execution.ts`, `src/workspace/commit.ts`) and copy-summary (`src/ui/planner/summary.ts`) exist. | 1) Confirm `TOREVIEW -> DONE HH:MM-HH:MM` action collapsing rounds & recording total duration/token summary; 2) **One-Click Layout Organizer** (`整理日志版面`): reorders Daily Note tasks into `正在做` -> `待办` -> `已完成`, sorted by `[#A] -> [#B] -> [#C]` inside each group while preserving full nested subtrees & `^block-id`s byte-for-byte; 3) **Archive Completed AI Tasks**: moves completed AI tasks grouped by date into configured archive note (e.g. `归档/AI协作日志.md`). | MUST NOT place `"tidy"` / `"undo"` controls inside v1 Planner toolbar (`UP-DRF-06`); expose in Agent Deck & Command Palette. | **Wave 1** |
| **M14** | **Dreaming 2.0: Per-Memory Markdown, `记忆.base`, Approval Modal & Context Layer** | **Missing** | None. | 1) `记忆/<slug>.md` store (`title`, `type`, `state`, `date`, `project`, `source` frontmatter) + auto-generated `记忆.base` Obsidian Bases YAML; 2) Distillation pipeline extracting candidate memories from confirmed logs (dedup + rejected-memory fingerprint suppression + `private` exclusion); 3) `MemoryReviewModal` (`记忆审阅 1/N`, Confirm/Reject/Superseded, Save & Next / Skip); 4) On approve, appends `⬆️ [[记忆/<title>]]` backlink under source task; 5) `Memory: 健康检查` command (orphan/pending/duplicate/conflict report); 6) Optional local zero-dep read-only Context Layer query exporter (FTS/keyword JSON index excluding `private` and AI auto-log subtrees). | Pure distillation/dedup/health-check engine in `src/core/dreaming-engine.ts`; backlink writes via `BlockWriteQueue`. | **Wave 4** |
| **M15** | **Local AI Collaboration Analytics Dashboard** | **Missing** | Single-day `ReviewView` exists (`src/ui/execution/review-view.ts`, `src/core/review.ts`). | Dedicated `CollaborationDashboardView` (`ItemView`): range tabs (`7天/30天/90天/最近一年/自定义`), quick actions (`会话面板`, `刷新数据`, `复制简报`), Honest-Data policy ("用量未提供" when missing, zero fabrication, 100% offline), 5 interactive panels: 52-week clickable Token Heatmap (opens that day's note/spiral) + 4 KPIs, 24h Rhythm & Concurrency stacked bar chart, cross-filtering Agent distribution bars, Model table (Token / Rounds / Cache Hit % / Active Time / Sessions), Project Effort list (sort modes, open project page, date drilldown, manual project override). | Pure aggregation & Markdown brief generator in `src/core/metrics.ts`; zero external charting library (pure SVG + CSS Grid). | **Wave 4** |
| **M16** | **Offline Security Replay & ACP Allowlist Guardrails** | **Missing** | None. | Offline read-only replay command (`最近 7 天 / 30 天`) scanning historical tool calls (shell, file R/W/delete, network, env vars), deterministic secret/key redactor (`src/core/redactor.ts`), configurable severity rules (`src/core/security-rules.ts`), Markdown report generator (`Agent Deck/安全审计.md`) with frontmatter `allowlist` (`path:<glob>`, `cmd:<pattern>`), summary callout, severity table + redacted samples, and one-click/live frontmatter parser feeding `GuardrailEnforcer` before ACP/CLI dispatch. | Zero unredacted secrets ever written to reports or notices. | **Wave 4** |
| **M17** | **macOS Menu Bar Companion & Cross-Platform Status Bar Popover** | **Missing** | None. | Local atomic state exporter (`menubar-bridge.ts`) writing a compact sanitized JSON snapshot (`DOING`/`WAITING` counts, today duration/tokens/7d delta, per-agent mini bars, active sessions) to `~/.spiral-day/menubar-state.json`; lightweight macOS companion app/script (`companion/macos/`, SwiftBar / native tray bridge with pin-to-top floating window & Obsidian URI callbacks `obsidian://spiral-day?...`); built-in Obsidian Status Bar pill + floating Popover for Windows/Linux/zero-install fallback. | Registers custom Obsidian protocol handler (`registerObsidianProtocolHandler`) cleanly disposed on unload; zero network sockets. | **Wave 4** |
| **M18** | **Full-Day Spiral Playback (6s Read-Only)** | **Partially Implemented** | `createPlannerPlayback` (`src/ui/planner/playback.ts`, `6_000ms` duration, `reducedMotion` & hidden-tab cancel) and `projectPlaybackMinute` (`src/core/day.ts`) already exist and are tested! | Add `1x / 2x` speed toggle, pause/resume & interactive timeline scrubber, and synchronize outer-rim Pomodoro arcs + inner-ring multi-agent concurrent tracks during playback while preserving the strict read-only zero-write guarantee. | Keep default `6_000ms` (`1x`) contract and `prefers-reduced-motion` behavior intact for existing playback tests. | **Wave 1** |
| **M19** | **Zero-Config Passive Mode & Progressive Disclosure** | **Missing** | First-run onboarding card exists for Plan Region markers (`src/ui/onboarding/first-run.ts`). | Auto-detect installed desktop AI clients on first run (lazy, non-blocking), 3-step minimal onboarding card (`01 开着 Obsidian -> 02 去做自己的事 -> 03 结束回看日记`), silent passive capture enabled cleanly out-of-the-box for detected clients (when user enables Agent Deck / Passive Mode), progressive feature toggles for Dispatch, Workbench, Kanban, Dreaming, and Security Guardrails, plus multi-day (7-day) spiral strip preview. | Keep v1 `executionEnabled: false` default intact for v1 lifecycle tests; passive mode activates cleanly via explicit setting / first-run toggle without mutating notes on bare `onload()`. | **Wave 2** |

---

## 3. Target Modular v2 Architecture (`src/`)

The v2 architecture preserves Spiral Day's strict inward dependency rule:

```mermaid
flowchart TB
  subgraph Adapters["Adapters & Editor Extensions (Obsidian Host Seam)"]
    A1["src/main.ts (Composition Root)"]
    A2["src/adapters/ (Views, Commands, Modals, Settings, Protocol)"]
    A3["src/editor/ (CM6 Suggest, Inline Widgets, Fractal Kanban, 4-Views)"]
  end

  subgraph UI["Pure Presentation Layer (DOM / SVG, Zero Vault I/O)"]
    U1["src/ui/planner/ (Spiral, Inner AI Tracks, Pomo Rail, Playback)"]
    U2["src/ui/deck/ (Sidebar 3-Views, Reply Inbox, Dispatch & Workbench Modals)"]
    U3["src/ui/dashboard/ & src/ui/dreaming/ & src/ui/security/ & src/ui/status/"]
  end

  subgraph Runtimes["Vault & Agent Deck Runtimes (Coordination & Queues)"]
    R1["src/runtime/ (NautilusProjectionRuntime, ExecutionApplication, V2Settings)"]
    R2["src/agent-deck/runtime/ (AgentDeckRuntime, AutoLogger, TriPaneCoordinator, MenuBarBridge)"]
    R3["src/agent-deck/collectors/ (19+ Builtins, ACP, JsonlCursor, ContainerDedup)"]
    R4["src/agent-deck/dispatch/ (ContextComposer, PromptDraft, AcpDispatcher, Guardrails, SquadOrchestrator, ReplyRouter)"]
  end

  subgraph CoreAndStorage["Pure Domain Core & Atomic Storage Seams"]
    C1["src/core/ (v1 Frozen + v2 Types, State Machine, Grammar v2, Pomo Rail, Dedup, Metrics, Dreaming, Security, Organizer)"]
    W1["src/workspace/ (v1 Frozen + JournalParser, JournalWriter, BlockWriteQueue, PrivacyFilter, MirrorSync, MemoryStore)"]
    H1["src/agent-deck/host/ (LocalHostPort: DesktopBridge | MemoryHost | MobileNoop)"]
  end

  Adapters --> UI
  Adapters --> Runtimes
  UI --> C1
  Runtimes --> C1
  Runtimes --> W1
  Runtimes --> H1
  W1 --> C1
```

### 3.1 Proposed File Tree (New Modules Highlighted)

```text
src/
├── main.ts                                  # Composition root (registers v1 + modular v2 engines cleanly)
├── core/                                    # 100% PURE (zero obsidian, DOM, or node:* imports)
│   ├── (existing 12 v1 files untouched)     # grammar-v1.ts, scheduler.ts, capacity.ts, day.ts, execution.ts, review.ts, ...
│   ├── v2-types.ts                          # Canonical shared domain types for Waves 1–4 (Section 4)
│   ├── task-state.ts                        # 10-state machine, transitions, v1<->v2 mapping, [#A/#B/#C] priority rules
│   ├── grammar-v2.ts                        # Keyword task parser, @agent/model/effort, inline progress, structured child lines
│   ├── spiral-v2.ts                         # Priority-first v2 scheduler, day-cutoff presets, inner-ring multi-agent lane packing
│   ├── pomo-rail.ts                         # Outer-rim Pomodoro reservation geometry (solid elapsed + dashed planned + hollow dot)
│   ├── journal-organizer.ts                 # Layout organizer (Doing->Todo->Done, [#A]->[#B]->[#C]) & archive block builder
│   ├── dedup.ts                             # Container deduplication (T3/Cindy/Orca <-> Claude/Codex) & interval-union merging
│   ├── metrics.ts                           # Collaboration KPIs, token cylinders, 52w heatmap, 24h concurrency, model/project analytics
│   ├── squad-planner.ts                     # 5 squad presets, readiness filter, JSON repair parser, batch conflict precheck
│   ├── dreaming-engine.ts                   # Memory distillation, dedup, rejected suppression, health check, top-K relevance ranker
│   ├── redactor.ts                          # Secret/API-key/token/PII deterministic redaction
│   └── security-rules.ts                    # Tool-call replay risk rules + frontmatter allowlist (path:/cmd:) matcher
├── workspace/                               # Markdown Single-Source-of-Truth & Atomic Write Safety
│   ├── (existing 17 v1 files untouched)     # plan-region.ts, primary-plan-resolver.ts, commit.ts, identity-index.ts, ...
│   ├── journal-parser.ts                    # Full Daily Note outline tree parser (parent/child tasks, rounds, ❓/✍️, ⬆️, ![[...]])
│   ├── journal-writer.ts                    # Byte-preserving atomic mutations (state flip, round append, - ⏱, ❓/✍️, ⬆️, archive)
│   ├── block-write-queue.ts                 # Per-file serialized FIFO write queue with ^block-id anchor & content-hash CAS
│   ├── privacy-filter.ts                    # Hard filter for private: true frontmatter, #private tags, excluded paths
│   ├── mirror-sync.ts                       # Cross-note ![[Note#^id]] resolver & bidirectional status writeback
│   └── memory-store.ts                      # 记忆/<slug>.md reader/writer + 记忆.base Obsidian Bases YAML generator
├── agent-deck/                              # Modular Agent Deck Engine (independently toggleable)
│   ├── host/
│   │   ├── host-port.ts                     # Narrow LocalHostPort interface (fs, watch, process, sqlite-readonly, env)
│   │   ├── desktop-bridge.ts                # ONLY file allowed to dynamically load local node:* built-ins on desktop
│   │   ├── memory-host.ts                   # Deterministic in-memory host adapter for unit/integration tests
│   │   └── mobile-noop-host.ts              # Zero-error graceful fallback on mobile/sandbox
│   ├── collectors/
│   │   ├── collector-types.ts               # AgentCollector interface & incremental FileCursor state
│   │   ├── jsonl-cursor.ts                  # Byte-offset + mtime incremental JSONL/JSON tailer (<80ms budget)
│   │   ├── sqlite-reader.ts                 # Built-in node:sqlite read-only wrapper + sqlite3 CLI / skip fallback
│   │   ├── builtin-registry.ts              # Registry & auto-detector for all 19+ built-in agents + Orca/Trae
│   │   ├── providers/                       # Grouped lightweight provider parsers (≤250 LOC each):
│   │   │   ├── intl-providers.ts            # Claude Code, Codex, Antigravity, Cursor, Gemini CLI
│   │   │   ├── oss-providers.ts             # OpenCode, Hermes, Grok Bot, T3 Code, Muse, Orca/Trae
│   │   │   └── cn-providers.ts              # DSH, MiniMax Code, QwenWork, Qoder, WorkBuddy, Kimi, Doubao, TeleAgent, Cindy
│   │   └── acp-collector.ts                 # Custom ACP CLI adapter & SSH/remote CLI transport hook
│   ├── dispatch/
│   │   ├── context-composer.ts              # Project cwd detection, parent/child context, skill loader, Top-K memory, privacy gate
│   │   ├── prompt-draft.ts                  # Agent Deck/派发/<slug>.md writer & reader
│   │   ├── guardrail-enforcer.ts            # Live ACP/CLI allowlist & risk check backed by 安全审计.md frontmatter
│   │   ├── acp-dispatcher.ts                # Spawns background / desktop-handoff / terminal / SSH ACP sessions
│   │   ├── squad-orchestrator.ts            # Multi-batch execution, upstream summary handoff, Steward & 15m stall check-in, failover
│   │   └── reply-router.ts                  # Routes Reply Inbox & in-note ✍️ answers back to waiting sessions
│   └── runtime/
│       ├── agent-deck-runtime.ts            # Lazy-started orchestrator managing scan loop, dedup, state snapshots, clean unload
│       ├── auto-logger.ts                   # Passive session -> Daily Note writer (rounds, - ⏱, long-reply offload)
│       ├── tri-pane-coordinator.ts          # <150ms Spiral <-> Journal <-> Agent Deck live selection & refresh coordinator
│       └── menubar-bridge.ts                # Atomic JSON snapshot writer for macOS companion + Status Bar state
├── editor/                                  # CodeMirror 6 & Reading View Extensions (zero mutation on render/view switch)
│   ├── at-suggest.ts                        # Obsidian EditorSuggest for @agent/model/effort + recommendation badges
│   ├── inline-widgets.ts                    # Paper-plane dispatch, drag handle, ASCII progress bar, token cylinders, fold bar, 看板 N
│   ├── fractal-kanban.ts                    # In-place CM6 Block Decoration Kanban + drag-to-status + Mirror Cards + Reading View
│   ├── record-views.ts                      # Per-block 4-view renderer (Outline/Table/Cards/Timeline), export, right-click Pin/Re-delegate
│   ├── reply-watcher.ts                     # Detects manual ✍️ 答: entry on line blur -> triggers ReplyRouter
│   └── line-highlighter.ts                  # CM6 StateEffect pulse-highlight when jumping from Spiral or Agent Deck
├── runtime/
│   ├── (existing 16 v1 files)
│   └── v2-settings.ts                       # Validated settings & preferences for Spiral v2, Agent Deck, Dreaming, Security, MenuBar
├── ui/
│   ├── planner/                             # Existing planner UI + v2 extensions:
│   │   ├── (existing 11 files)
│   │   ├── pomo-bar.ts                      # 🍅 [15m][25m][自定义][▶] bar, countdown strip, WebAudio chime
│   │   ├── inner-tracks.ts                  # Concentric inner-ring multi-agent SVG tracks & hover detail bar
│   │   └── day-lists.ts                     # Grouped lower lists (主线/固定事件/接下来/排不下/已完成/人机协作) + 7d strip
│   ├── deck/
│   │   ├── deck-view.ts                     # Agent Deck sidebar layout (search, quick actions, KPI, 3-views, agent matrix)
│   │   ├── reply-inbox.ts                   # NEEDOK? cards, quick option pills, reply input
│   │   ├── dispatch-modal.ts                # Dispatch preview draft modal (mode/destination/cwd/privacy summary)
│   │   └── workbench-modal.ts               # Project Workbench modal (5 presets, roles, Steward, AI split, batch dispatch)
│   ├── dreaming/
│   │   ├── memory-review-modal.ts           # 记忆审阅 1/N approval modal
│   │   └── memory-health-modal.ts           # Memory health check modal
│   ├── dashboard/
│   │   ├── analytics-view.ts                # AI Collaboration Review full-page dashboard + Copy Brief
│   │   ├── heatmap-svg.ts                   # Clickable 52-week token heatmap SVG
│   │   ├── rhythm-chart.ts                  # 24h stacked active/concurrency bar chart SVG
│   │   └── project-drilldown.ts             # Agent/Model/Project cross-filtered tables & project override
│   ├── security/
│   │   └── audit-report-renderer.ts         # Markdown serializer for Agent Deck/安全审计.md + live guardrail sync helper
│   └── status/
│       └── status-bar-popover.ts            # Cross-platform Obsidian Status Bar pill & floating popover
├── adapters/
│   ├── (existing 19 files)
│   ├── agent-deck-view.ts                   # ItemView wrapper for AgentDeckView
│   ├── dashboard-view.ts                    # ItemView wrapper for CollaborationDashboardView
│   ├── v2-commands.ts                       # Command palette registration for v2 commands
│   ├── protocol-handler.ts                  # obsidian://spiral-day?... deep links (open session/line/deck/rescan)
│   └── drag-drop-bridge.ts                  # HTML5 drag payload codec between CM6 lines and Agent Deck cards
├── i18n/locales/{en,zh-CN}/
│   ├── (existing shared/planner/execution/review catalogs)
│   ├── agent-deck.ts                        # Equal-key en & zh-CN catalog for Agent Deck, Dispatch, Workbench, Reply Inbox
│   ├── kanban.ts                            # Equal-key en & zh-CN catalog for Fractal Kanban & 4-View Switcher
│   └── insights.ts                          # Equal-key en & zh-CN catalog for Dreaming, Dashboard, Security, Menu Bar
styles/                                      # Auto-concatenated into root styles.css by esbuild.config.mjs
├── (existing 5 CSS files untouched)
├── spiral-v2.css                            # Pomo reservation rail, inner AI tracks, [#A/#B/#C] badges, 5-state colors
├── agent-deck.css                           # Sidebar deck, reply inbox, dispatch & workbench modals
├── cm6-widgets.css                          # Inline widgets, 4-views (table/cards/timeline), pulse highlight
├── kanban.css                               # In-place fractal kanban swimlanes & mirror cards
└── insights.css                             # Dreaming modal, Dashboard charts/heatmap, Status Bar popover
companion/
└── macos/
    ├── spiral-day-menubar.mjs               # Zero-dep local reader/SwiftBar/xbar companion script + install instructions
    └── README.md                            # Setup guide for macOS menu bar pin-to-top companion
```

---

## 4. Shared Canonical Domain Types (`src/core/v2-types.ts`)

Every Wave 1–4 module imports domain types exclusively from `src/core/v2-types.ts` (and existing `src/core/model.ts` / `src/core/day.ts`) to prevent architectural drift. All types conform to `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`.

```ts
// src/core/v2-types.ts — Wave 1 canonical contract consumed by Waves 1–4

export type TaskLifecycleState =
  | "plain"
  | "todo"
  | "doing"
  | "delegated"
  | "needok"
  | "toreview"
  | "paused"
  | "waiting"
  | "done"
  | "suspended"
  | "cancelled";

export type TaskPriority = "A" | "B" | "C";

export type EffortLevel = "low" | "medium" | "high" | "xhigh";

export type AgentProviderId =
  | "claude"
  | "codex"
  | "antigravity"
  | "cursor"
  | "gemini-cli"
  | "opencode"
  | "hermes"
  | "grok-bot"
  | "t3-code"
  | "muse"
  | "deepseek-harness"
  | "minimax-code"
  | "qwenwork"
  | "qoder"
  | "workbuddy"
  | "kimi-code"
  | "doubao-work"
  | "teleagent"
  | "cindy"
  | "orca"
  | "trae"
  | `acp:${string}`;

export interface AgentMention {
  readonly provider: AgentProviderId;
  readonly model?: string;
  readonly effort?: EffortLevel;
}

export interface SessionBinding {
  readonly provider: AgentProviderId;
  readonly sessionId: string;
  readonly title: string;
  readonly uri: string; // e.g. agent-deck://session/claude/sess_xxx
}

export interface StructuredRound {
  readonly index: number; // 1-based (① ② ③ ...)
  readonly provider: AgentProviderId;
  readonly taskSummary: string;
  readonly conclusion: string;
  readonly pinned: boolean;
  readonly sessionId?: string;
  readonly lineNumber: number;
}

export interface QuestionAnswerPair {
  readonly questionId?: string; // ^q-...
  readonly question: string;
  readonly quickOptions: readonly string[];
  readonly answer?: string;
  readonly questionLine: number;
  readonly answerLine?: number;
}

export interface MirrorCardRef {
  readonly rawEmbed: string; // ![[Note#^block-id]]
  readonly targetNote: string;
  readonly targetBlockId: string;
  readonly lineNumber: number;
}

export interface TimeLogChild {
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly durationMinutes: number;
  readonly lineNumber: number;
}

export interface JournalTaskNode {
  readonly id: string; // blockId when present, else deterministic line key
  readonly blockId?: string;
  readonly path: string;
  readonly lineNumber: number;
  readonly indent: number;
  readonly state: TaskLifecycleState;
  readonly priority?: TaskPriority;
  readonly title: string;
  readonly rawFirstLine: string;
  readonly timeRange?: Readonly<{ startMinutes: number; endMinutes: number }>;
  readonly estimateMinutes?: number;
  readonly manualProgressText?: string; // e.g. "25%", "1/3", "一半"
  readonly progressPercent: number;
  readonly mention?: AgentMention;
  readonly projectLinks: readonly string[];
  readonly skillLinks: readonly string[];
  readonly sessionBindings: readonly SessionBinding[];
  readonly rounds: readonly StructuredRound[];
  readonly qaPairs: readonly QuestionAnswerPair[];
  readonly timeLogs: readonly TimeLogChild[];
  readonly memoryBacklinks: readonly string[];
  readonly mirrorRefs: readonly MirrorCardRef[];
  readonly children: readonly JournalTaskNode[];
}

export interface PomodoroReservation {
  readonly active: boolean;
  readonly startedAtEpochMs: number;
  readonly plannedDurationMinutes: number;
  readonly startMinutesOfDay: number;
  readonly elapsedMinutes: number;
  readonly plannedEndMinutesOfDay: number;
  readonly boundTaskId?: string;
  readonly boundTaskTitle?: string;
  readonly boundTaskPath?: string;
}

export interface AgentTrackSegment {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly state: TaskLifecycleState;
  readonly lane: number; // 0..N concentric non-overlapping inner-ring track
  readonly blockId?: string;
  readonly sourcePath?: string;
  readonly tokens?: number;
}

export type SessionStatus = "running" | "waiting-reply" | "unclaimed" | "completed" | "error";

export interface TokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number; // undefined => "用量未提供" (Honest Data Policy)
}

export interface CollectorToolCall {
  readonly toolName: string;
  readonly command?: string;
  readonly targetPath?: string;
  readonly summary: string;
  readonly timestampEpochMs: number;
}

export interface CollectorSession {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly containerProvider?: AgentProviderId; // e.g. "t3-code" | "cindy" | "orca"
  readonly parentSessionId?: string; // subagent nesting
  readonly title: string;
  readonly workspacePath?: string;
  readonly projectName?: string;
  readonly model?: string;
  readonly status: SessionStatus;
  readonly startedAtEpochMs: number;
  readonly lastActiveAtEpochMs: number;
  readonly activeIntervals: readonly Readonly<{ startMs: number; endMs: number }>[];
  readonly usage: TokenUsage;
  readonly rounds: readonly Readonly<{
    index: number;
    taskSummary: string;
    conclusion: string;
    timestampEpochMs: number;
  }>[];
  readonly pendingQuestion?: Readonly<{
    question: string;
    quickOptions: readonly string[];
    detectedAtEpochMs: number;
  }>;
  readonly toolCalls: readonly CollectorToolCall[];
  readonly boundBlockId?: string;
  readonly boundNotePath?: string;
  readonly firstPromptFingerprint?: string;
}

export interface MergedTaskTelemetry {
  readonly dedupActiveMinutes: number;
  readonly totalTokens: number | null; // null => "用量未提供"
  readonly cylinderCount: number; // 0..5 visual purple token cylinders
  readonly sessionCount: number;
  readonly providers: readonly AgentProviderId[];
}

export type PermissionMode = "plan" | "auto" | "accept-edits" | "manual";
export type DispatchDestination = "background" | "desktop-handoff" | "terminal";
export type RecordViewMode = "outline" | "table" | "cards" | "timeline";
export type DeckGroupMode = "project" | "status" | "list";
export type SquadPresetId = "fullstack" | "debug-refactor" | "research-docs" | "deep-report" | "deep-writing";

export interface DispatchContextBundle {
  readonly taskTitle: string;
  readonly blockId?: string;
  readonly sourcePath: string;
  readonly projectName?: string;
  readonly workspacePath?: string;
  readonly parentBreadcrumbs: readonly string[];
  readonly childLines: readonly string[];
  readonly injectedMemories: readonly MemoryEntry[];
  readonly skillContents: readonly Readonly<{ name: string; content: string }>[];
  readonly skippedPrivateNotesCount: number;
  readonly manualProgressHint?: string;
}

export type MemoryType = "项目经验" | "事实" | "偏好" | "待验证规律";
export type MemoryState = "待审阅" | "有效" | "拒绝" | "已被替代";

export interface MemoryEntry {
  readonly slug: string;
  readonly path: string;
  readonly title: string;
  readonly type: MemoryType;
  readonly state: MemoryState;
  readonly date: string; // YYYY-MM-DD
  readonly project?: string;
  readonly sourceLink?: string; // [[日记/2026_11_24#^ad-wb-sync]]
  readonly body: string;
  readonly fingerprint: string;
}

export type SecuritySeverity = "high" | "medium" | "low";

export interface AllowlistRule {
  readonly kind: "path" | "cmd";
  readonly pattern: string;
  readonly raw: string;
}

export interface SecurityFinding {
  readonly ruleId: string;
  readonly category: string;
  readonly severity: SecuritySeverity;
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly timestampEpochMs: number;
  readonly redactedSnippet: string;
  readonly allowlisted: boolean;
}

export interface MenuBarStateSnapshot {
  readonly generatedAtEpochMs: number;
  readonly vaultName: string;
  readonly activeMinutesToday: number;
  readonly sevenDayDeltaPercent: number | null;
  readonly totalTokensToday: number | null;
  readonly sessionCountToday: number;
  readonly doingCount: number;
  readonly waitingCount: number;
  readonly agents: readonly Readonly<{
    provider: AgentProviderId;
    activeMinutes: number;
    doingCount: number;
    waitingCount: number;
  }>[];
  readonly activeSessions: readonly Readonly<{
    sessionId: string;
    provider: AgentProviderId;
    title: string;
    projectName?: string;
    status: SessionStatus;
    obsidianUri: string;
  }>[];
}
```

---

## 5. Wave 1–4 Implementation Plan & Ownership Boundaries

Each wave has **strict file ownership**, explicit dependencies on prior waves, and a mandatory verification gate (`npm run verify` must pass after EVERY wave).

### Wave 1 · Core Data Contract + Enhanced Spiral Day (`M06`, `M12`, `M13`, `M18`) — 2.0h

- **Scope**:
  - Canonical shared types (`src/core/v2-types.ts`) and 10-state machine + `[#A/#B/#C]` mainline priority rules (`src/core/task-state.ts`, `src/core/grammar-v2.ts`).
  - Priority-first v2 scheduler + day-cutoff presets + inner-ring multi-agent lane packing (`src/core/spiral-v2.ts`).
  - Outer-rim Pomodoro reservation rail math (`src/core/pomo-rail.ts`: solid elapsed arc + dashed remaining arc + hollow endpoint + non-overlapping outer radius offset) + `- ⏱ HH:MM–HH:MM · 共 Xm` writeback helper + lightweight WebAudio chime + countdown bar (`src/ui/planner/pomo-bar.ts`).
  - Spiral UI upgrades: 5+ semantic colors, inner-ring AI tracks (`src/ui/planner/inner-tracks.ts`), hover detail strip with `[详情]`, double-click jump to Daily Note line via `ObsidianSourceNavigator`, grouped lower lists (`src/ui/planner/day-lists.ts`), enhanced playback (`1x/2x`, pause/resume, scrubber, inner-track sync in `src/ui/planner/playback.ts`).
  - Journal Organizer & Archive engine (`src/core/journal-organizer.ts`), safe Daily Note parser/writer & per-file `^block-id` CAS write queue (`src/workspace/journal-parser.ts`, `src/workspace/journal-writer.ts`, `src/workspace/block-write-queue.ts`), v2 settings module (`src/runtime/v2-settings.ts`), and `styles/spiral-v2.css`.
- **Owned Files**:
  - New: `src/core/{v2-types,task-state,grammar-v2,spiral-v2,pomo-rail,journal-organizer}.ts`, `src/workspace/{journal-parser,journal-writer,block-write-queue}.ts`, `src/runtime/v2-settings.ts`, `src/ui/planner/{pomo-bar,inner-tracks,day-lists}.ts`, `styles/spiral-v2.css`, `tests/core/v2-spiral/{*.test.ts,run.mjs}`, `tests/workspace/journal/{*.test.ts,run.mjs}`.
  - Surgical updates: `src/ui/planner/{geometry,spiral,playback,view}.ts`, `src/adapters/planner-view.ts`, `src/i18n/locales/{en,zh-CN}/planner.ts`.
  - **Do NOT touch**: `src/core/grammar-v1.ts`, `src/workspace/plan-region.ts`, `src/workspace/commit.ts` (keep 100% of v1 parity untouched).
- **Acceptance**: All v1 tests + new unit tests for 10-state machine, `[#A/#B/#C]` scheduling, Pomo reservation SVG arc geometry, inner-track lane packing, playback `1x/2x`/pause/scrub, layout organizer subtree preservation, and archive writes pass `npm run verify`.

### Wave 2 · Agent Deck Collector Engine, 19+ Adapters, Dedup, Sidebar & Passive Logger (`M03`, `M08`, `M10`, `M19`) — 2.5h

- **Scope**:
  - Narrow desktop host bridge (`src/agent-deck/host/{host-port,desktop-bridge,memory-host,mobile-noop-host}.ts`) + ADR in `docs/decisions/` scoping local-only Node built-in allowlist in `esbuild.config.mjs` (keeping network/telemetry/electron strictly blocked).
  - Incremental JSONL/JSON cursor tailer (`jsonl-cursor.ts`, `<80ms` incremental scan budget) & zero-native-dep `node:sqlite` reader (`sqlite-reader.ts` with fallback).
  - All **19+ built-in agent collectors** (`intl-providers.ts`, `oss-providers.ts`, `cn-providers.ts`, `builtin-registry.ts`) + **Custom ACP CLI collector** (`acp-collector.ts` with SSH remote hook).
  - Deterministic **Container Deduplication** (`src/core/dedup.ts` for T3 Code / Cindy / Orca over Claude/Codex) & **Multi-Session Telemetry Merger** (`src/core/metrics.ts`: interval-union duration + token cylinders).
  - `AgentDeckRuntime` (lazy startup, clean unload, zero `onload()` vault reads/writes) + `AutoLogger` (structured `①②③` rounds with bold task/conclusion, 3 verbosity tiers, non-destructive `- ⏱`, manual title/progress preservation, long-reply attachment offload).
  - `AgentDeckView` sidebar (`src/adapters/agent-deck-view.ts`, `src/ui/deck/deck-view.ts`, `styles/agent-deck.css`): search, quick actions (`整理日志版面` / `归档已完成` / `跳到正在做`), Today KPI + 24h sparkline, 3 views (`按项目` / `按状态` / `列表`), subagent nesting, 2-col Agent Matrix (star up to 2 primary agents), and **Zero-Config Passive Mode** 3-step onboarding (`M19`).
- **Owned Files**:
  - New: `src/core/{dedup,metrics}.ts`, `src/agent-deck/host/*`, `src/agent-deck/collectors/**`, `src/agent-deck/runtime/{agent-deck-runtime,auto-logger}.ts`, `src/ui/deck/deck-view.ts`, `src/adapters/agent-deck-view.ts`, `src/i18n/locales/{en,zh-CN}/agent-deck.ts`, `styles/agent-deck.css`, `docs/decisions/agent-deck-desktop-host-boundary.md`, `tests/agent-deck/collectors/{*.test.ts,run.mjs}`, `tests/agent-deck/dedup-logger/{*.test.ts,run.mjs}`.
  - Surgical updates: `esbuild.config.mjs` (scoped desktop-bridge import policy + lifecycle stubs), `src/main.ts`, `src/adapters/settings.ts`.
- **Acceptance**: Contract tests for all 19+ providers + custom ACP against fixture logs, container dedup & overlap-union tests, concurrent `BlockWriteQueue` race tests, 10x lifecycle leak test, and `npm run verify` all green.

### Wave 3 · Interactive Loop: Inline Dispatch, Drag-Drop, Workbench, CM6 Fractal Kanban, Reply Inbox, 4-Views & Tri-Pane Sync (`M01`, `M02`, `M04`, `M05`, `M07`, `M09`, `M11`) — 2.5h

- **Scope**:
  - **Privacy Filter** (`src/workspace/privacy-filter.ts`: hard-excludes `private: true` / `#private` / excluded folders) + **Context Composer** (`context-composer.ts`: `[[Project]]` frontmatter `cwd/repo_path`, breadcrumbs, skills, Top-K valid memories) + **Draft File Persistence** (`prompt-draft.ts`: `Agent Deck/派发/<slug>.md`) + **ACP Dispatcher** (`acp-dispatcher.ts`: background / desktop handoff / terminal / SSH).
  - **Inline Dispatch UI (`M01`)**: `at-suggest.ts` (`@agent/model/effort`), `inline-widgets.ts` (paper plane, drag handle, live ASCII progress bar, token cylinders, fold bar, `看板 N` badge), `dispatch-modal.ts`, editor context menu extensions.
  - **Drag-to-Dispatch & Drag-to-Bind (`M02`)**: `drag-drop-bridge.ts` supporting line -> agent card dispatch (`Shift` preview) and session card -> task line (nested default / `Alt` 1:1 merge / empty-line create).
  - **Project Workbench & Squad Orchestrator (`M04`)**: `src/core/squad-planner.ts` (5 readiness-aware presets, JSON repair, same-batch conflict precheck), `squad-orchestrator.ts` (batch handoff, Steward auto-summary, max 2 follow-ups, 15m stall check-in, quota failover), `workbench-modal.ts`.
  - **CM6 In-Place Fractal Kanban (`M05`)**: `fractal-kanban.ts` + `mirror-sync.ts` (`看板 N` <-> `大纲` zero-mutation toggle, 4 swimlanes, drag-to-status atomic write, quick-add child, Reading View read-only board, `![[Note#^id]]` Mirror Cards with bidirectional source writeback).
  - **Reply Inbox & Inline Q&A (`M07`)**: `reply-router.ts`, `reply-inbox.ts` (`NEEDOK?`, `❓`, quick option pills, `[原文]`, `[先记下回答]` / `[发回并续跑]`), `reply-watcher.ts` (in-note `✍️ 答:` auto-resume).
  - **Per-Block Four-View Switcher & Right-Click Actions (`M09`)**: `record-views.ts` (Outline / Table / Cards / Timeline pure renderers + PDF/HTML/Markdown/JSON/CSV export + right-click Pin / Re-delegate with model picker / Switch view / Open session).
  - **Tri-Pane Coordinator (`M11`)**: `tri-pane-coordinator.ts` + `line-highlighter.ts` (`<150ms` Spiral <-> Journal <-> Deck sync + pulse highlight).
- **Owned Files**:
  - New: `src/core/squad-planner.ts`, `src/workspace/{privacy-filter,mirror-sync}.ts`, `src/agent-deck/dispatch/{context-composer,prompt-draft,acp-dispatcher,squad-orchestrator,reply-router}.ts`, `src/agent-deck/runtime/tri-pane-coordinator.ts`, `src/editor/*`, `src/ui/deck/{reply-inbox,dispatch-modal,workbench-modal}.ts`, `src/adapters/drag-drop-bridge.ts`, `src/i18n/locales/{en,zh-CN}/kanban.ts`, `styles/{cm6-widgets,kanban}.css`, `tests/editor/{*.test.ts,run.mjs}`, `tests/agent-deck/workflow/{*.test.ts,run.mjs}`.
  - Surgical updates: `src/main.ts`, `src/ui/deck/deck-view.ts`, `src/adapters/planner-view.ts`.
- **Acceptance**: Pure unit tests for context composer/privacy gate/squad conflict precheck/mirror sync/4-view exporters, headless DOM tests for CM6 widgets/Kanban/4-views proving zero Markdown mutation on view switching, and `npm run verify` green.

### Wave 4 · Dreaming 2.0, Analytics Dashboard, Security Replay & macOS Menu Bar Companion (`M14`, `M15`, `M16`, `M17`) — 1.5h

- **Scope**:
  - **Dreaming 2.0 (`M14`)**: `src/core/dreaming-engine.ts` (distillation, dedup, rejected suppression, relevance scoring, health check), `src/workspace/memory-store.ts` (`记忆/<slug>.md` + `记忆.base` Obsidian Bases YAML), `memory-review-modal.ts` (`1/N`, Approve/Reject/Superseded + `⬆️ [[记忆/...]]` backlink writeback), `memory-health-modal.ts`, optional local read-only Context Layer query CLI script (`scripts/context-layer-query.mjs` excluding `private` and AI log subtrees).
  - **AI Collaboration Analytics Dashboard (`M15`)**: `dashboard-view.ts`, `analytics-view.ts`, `heatmap-svg.ts` (52w clickable heatmap), `rhythm-chart.ts` (24h stacked active/concurrency SVG), `project-drilldown.ts` (Agent/Model/Project cross-filtering, manual project override, Honest-Data "用量未提供", Copy Markdown Brief).
  - **Security Replay & ACP Guardrails (`M16`)**: `src/core/redactor.ts`, `src/core/security-rules.ts`, `src/agent-deck/dispatch/guardrail-enforcer.ts`, `src/ui/security/audit-report-renderer.ts` (`Agent Deck/安全审计.md` with frontmatter `allowlist` live-synced to ACP dispatcher).
  - **Menu Bar Companion & Status Bar Fallback (`M17`)**: `src/agent-deck/runtime/menubar-bridge.ts` (`~/.spiral-day/menubar-state.json`), `src/adapters/protocol-handler.ts` (`obsidian://spiral-day?...`), `src/ui/status/status-bar-popover.ts` (cross-platform fallback), `companion/macos/spiral-day-menubar.mjs` & setup README.
- **Owned Files**:
  - New: `src/core/{dreaming-engine,redactor,security-rules}.ts`, `src/workspace/memory-store.ts`, `src/agent-deck/dispatch/guardrail-enforcer.ts`, `src/agent-deck/runtime/menubar-bridge.ts`, `src/ui/{dreaming,dashboard,security,status}/*`, `src/adapters/{dashboard-view,v2-commands,protocol-handler}.ts`, `src/i18n/locales/{en,zh-CN}/insights.ts`, `styles/insights.css`, `companion/macos/*`, `scripts/context-layer-query.mjs`, `tests/insights/{*.test.ts,run.mjs}`.
  - Surgical updates: `src/main.ts`, `src/agent-deck/dispatch/acp-dispatcher.ts` (wire `GuardrailEnforcer`), `src/agent-deck/dispatch/context-composer.ts` (wire `MemoryStore`).
- **Acceptance**: Dreaming approval/rejection/backlink/health-check tests, Dashboard honest-data & aggregation tests, Security redactor + allowlist + live ACP block tests, Menu Bar JSON schema & protocol handler tests, plus full `npm run verify`, `npm run validate:provenance`, `node --test tests/release/*.test.mjs`, and `node scripts/check-planning-docs.mjs --sha HEAD`.

---

## 6. Verification Strategy Across Waves 1–5

| Verification Layer | Tool / Command | Pass Criteria |
|---|---|---|
| Type Safety | `tsc --noEmit --skipLibCheck && tsc --project tsconfig.tests.json` | 0 errors under `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` |
| Static Policy & Provenance | `npm run validate && npm run validate:provenance` | Manifest/package/provenance valid; zero network/telemetry/electron tokens; Node built-ins strictly confined to `src/agent-deck/host/desktop-bridge.ts` |
| Unit & Contract Tests | `npm test` (auto-discovers every `tests/**/run.mjs` & `*.test.mjs`) | 100% pass, 0 skipped; covers all v1 parity + v2 parsers, state machines, dedup, atomic CAS writes, 19+ collectors, CM6 view models, Dreaming, analytics, security redactor |
| Lifecycle & Memory Leak | `esbuild.config.mjs` 10x `onload()/unload()` VM test | 0 leaked views/commands/listeners/timers/DOM nodes; 0 synchronous `onload()` vault reads/writes |
| Deterministic Bundle | `npm run build` | Byte-identical `main.js` and `styles.css` across dual clean builds; zero esbuild warnings |
| Planning Docs & Release Gates | `node --test tests/release/*.test.mjs && node scripts/check-planning-docs.mjs --sha HEAD` | 63/63 release tests & 15/15 planning audit categories pass |
| Visual / DOM / SVG Checks (Wave 5) | Headless DOM & Playwright render harness (extending `tests/ui/planner-controls/` & `tests/ui/review/`) | Verify Spiral SVG (outer Pomo rail + inner AI tracks), CM6 Fractal Kanban, 4-views, Workbench modal, Dashboard SVG charts in light/dark themes & `en`/`zh-CN` |
