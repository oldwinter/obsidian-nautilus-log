# Spiral Day macOS Menu Bar Companion

Local-only menu bar companion reading `~/.spiral-day/menubar-state.json` written atomically by the Obsidian **Spiral Day** plugin (`Enable macOS Menu Bar JSON bridge` setting).

Zero network requests, zero Accessibility permissions, zero shell execution in the app. All clicks jump back to Obsidian through the validated `obsidian://spiral-day?...` protocol handler.

## Option A: SwiftBar / xbar (Zero Build)

1. Enable **macOS Menu Bar JSON bridge** in Obsidian -> Spiral Day settings.
2. Link the standalone Node script into your SwiftBar plugins directory:

```sh
chmod +x companion/macos/spiral-day-menubar.mjs
ln -sf "$(pwd)/companion/macos/spiral-day-menubar.mjs" "$HOME/Library/Application Support/SwiftBar/Plugins/spiral-day.10s.mjs"
```

3. Verify locally from terminal:

```sh
node companion/macos/spiral-day-menubar.mjs
node companion/macos/spiral-day-menubar.mjs --json
```

## Option B: Native SwiftUI Menu Bar App (recommended)

Requires macOS 13+ and the Xcode Command Line Tools (`xcode-select --install`). No Xcode project, no package manager, no third-party dependencies.

```sh
# Builds ~/Applications/SpiralDayMenubar.app
bash companion/macos/build-menubar-app.sh

# Or choose a destination (a path without .app becomes a directory)
bash companion/macos/build-menubar-app.sh --output /Applications
bash companion/macos/build-menubar-app.sh --output /tmp/SpiralDayMenubar.app

open ~/Applications/SpiralDayMenubar.app
```

The helper writes a `Contents/Info.plist` with `LSUIElement = true` (no Dock icon), bundle id `dev.spiralday.menubar`, and `LSMinimumSystemVersion = 13.0`.

### What the app shows

- **Menu bar title**: live duration plus attention markers, e.g. `🤖 6h17m · 1✋` (waiting), `🤖 6h17m · 1◔` (rate-limited), `🤖 6h17m · 1跑` (running), compact `🤖 Spiral Day` when idle.
- **Popover header**: duration, tokens, session count, the 7-day delta pill, and a pin toggle (`置顶悬浮` / `已置顶`).
- **Status strip**: `DOING` / `WAITING` / optional `HITLIMIT` counts plus a freshness badge. Older than 90 seconds shows `Obsidian 未运行 · 显示上次快照 (Xm 前)`.
- **Agent pills**: two-column grid with each provider's calibrated color.
- **Session cards**: newest urgent sessions first. Clicking a card opens the bound note (`action=jump`) or focuses the unbound session (`action=focus-session`).
- **Footer**: `打开面板`, `重新扫描`, `隐藏`, and a subtle `退出` so the accessory app can always be quit without Activity Monitor.

Simplified Chinese and English strings follow `state.locale`, falling back to the macOS locale.

### Updates and safety

The app watches the `~/.spiral-day/` directory with a `DispatchSource`, so atomic temp-file rename-replace writes appear in under 50ms. A 30-second fallback timer only refreshes the relative stale-age label and retries the watcher if the directory appears after launch.

Reads are bounded to 2 MB, symlinks on `menubar-state.json` are rejected (`O_NOFOLLOW` plus an `fstat` regular-file check), and every `obsidian://spiral-day` URL is validated (scheme, host, allowed action, traversal-free `file` / `sessionId`) before `NSWorkspace.open`.

Optional: add `SpiralDayMenubar.app` in **System Settings -> General -> Login Items** if you want it at login.

## 中文快速指南

1. 在 Obsidian 的 Spiral Day 设置中开启 **启用 macOS 菜单栏状态桥接**（插件会在每次扫描后原子写入 `~/.spiral-day/menubar-state.json`，零网络请求）。
2. **推荐方式（原生 SwiftUI 菜单栏）**：运行 `bash companion/macos/build-menubar-app.sh`，然后 `open ~/Applications/SpiralDayMenubar.app`。菜单栏会显示 `🤖 6h17m · 1✋` 这类实时摘要，点开即可看到 DOING / WAITING / HITLIMIT、彩色 Agent 胶囊、可点击会话卡片，以及「打开面板 / 重新扫描 / 隐藏 / 退出」。置顶后弹窗常驻。
3. **零构建方式（SwiftBar / xbar）**：把 `companion/macos/spiral-day-menubar.mjs` 软链到 SwiftBar 插件目录即可每 10 秒刷新，并支持 `delta7dPercent`、`hitLimitCount`、`currentAction` 与 `focus-session` 跳转。
