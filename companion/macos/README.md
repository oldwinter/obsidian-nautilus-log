# Spiral Day macOS Menu Bar Companion

Local-only menu bar companion reading `~/.spiral-day/menubar-state.json` written atomically by the Obsidian **Spiral Day** plugin (`Enable macOS Menu Bar JSON bridge` setting).

Zero network requests; all clicks jump back to Obsidian via the `obsidian://spiral-day?...` protocol handler.

## Option A: SwiftBar / xbar (Zero Build)

1. Enable **macOS Menu Bar JSON bridge** in Obsidian -> Spiral Day settings.
2. Link the standalone Node script into your SwiftBar plugins directory:

```sh
chmod +x companion/macos/spiral-day-menubar.mjs
ln -sf "$(pwd)/companion/macos/spiral-day-menubar.mjs" \
  "$HOME/Library/Application Support/SwiftBar/Plugins/spiral-day.10s.mjs"
```

3. Verify locally from terminal:

```sh
node companion/macos/spiral-day-menubar.mjs
node companion/macos/spiral-day-menubar.mjs --json
```

## Option B: Native macOS SwiftUI Menu Bar App (Pin-on-Top Popover)

Compile directly with Xcode Command Line Tools (`swiftc`) on macOS 13+:

```sh
swiftc -O -framework AppKit -framework SwiftUI \
  companion/macos/SpiralDayMenubar.swift \
  -o /tmp/SpiralDayMenubar
/tmp/SpiralDayMenubar
```

---

## 中文快速指南

1. 在 Obsidian 的 Spiral Day 设置中开启 **启用 macOS 菜单栏状态桥接**（插件会在每次扫描后原子写入 `~/.spiral-day/menubar-state.json`，零网络请求）。
2. **推荐方式（SwiftBar / xbar）**：将 `companion/macos/spiral-day-menubar.mjs` 软链到 SwiftBar 插件目录即可每 10 秒自动刷新菜单栏状态并支持点击跳转回 Obsidian。
3. **原生方式（SwiftUI 置顶悬浮窗）**：运行上方 `swiftc` 命令编译 `SpiralDayMenubar.swift` 即可获得带「已置顶 · 始终显示」的原生 macOS 菜单栏伴侣。
