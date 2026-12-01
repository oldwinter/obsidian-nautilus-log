import AppKit
import Combine
import Foundation
import SwiftUI

// MARK: - Wire format (additive schema v1)

struct MenubarAgentPill: Decodable, Identifiable {
    var id: String { provider }
    let provider: String
    let displayName: String?
    let colorHex: String?
    let activeMinutes: Int
    let doingCount: Int
    let waitingCount: Int
}

struct MenubarSessionEntry: Decodable, Identifiable {
    var id: String { sessionId }
    let sessionId: String
    let provider: String
    let project: String
    let status: String
    let title: String
    let summary: String
    let activeMinutes: Int
    let tokens: Int?
    let deepLink: String
    let currentAction: String?
    let pendingApprovalTool: String?
    let isBound: Bool?
}

struct MenubarState: Decodable {
    let updatedAt: String
    let vaultName: String
    let todayDurationMinutes: Int
    let todayTokens: Int?
    let sessionCount: Int
    let delta7dPercent: Int?
    let doingCount: Int
    let waitingCount: Int
    let hitLimitCount: Int?
    let locale: String?
    let agentPills: [MenubarAgentPill]
    let sessions: [MenubarSessionEntry]
}

// MARK: - Formatting & localization

func formatMenubarDuration(_ minutes: Int) -> String {
    let total = max(0, minutes)
    let hours = total / 60
    let remainder = total % 60
    if hours == 0 { return "\(remainder)m" }
    if remainder == 0 { return "\(hours)h" }
    return "\(hours)h\(remainder)m"
}

func formatMenubarTokens(_ tokens: Int?) -> String {
    guard let tokens else { return "—" }
    if tokens >= 1_000_000_000 { return String(format: "%.1fB", Double(tokens) / 1_000_000_000) }
    if tokens >= 1_000_000 { return String(format: "%.1fM", Double(tokens) / 1_000_000) }
    if tokens >= 1_000 { return String(format: "%.0fk", Double(tokens) / 1_000) }
    return String(tokens)
}

func menubarProviderLabel(_ provider: String, displayName: String?) -> String {
    if let displayName, !displayName.isEmpty { return displayName }
    let base = provider.hasPrefix("acp:") ? String(provider.dropFirst(4)) : provider
    guard let first = base.first else { return "Agent" }
    return String(first).uppercased() + String(base.dropFirst())
}

/// Calibrated palette shared with `menubar-bridge.ts` and the SwiftBar companion.
func menubarProviderColorHex(_ provider: String) -> String {
    switch provider {
    case "claude": return "#EA6A3B"
    case "codex": return "#3B82F6"
    case "workbuddy": return "#10B981"
    case "deepseek-harness": return "#6366F1"
    case "qoder": return "#8B5CF6"
    case "opencode": return "#06B6D4"
    default: return "#64748B"
    }
}

struct L10n {
    let isZh: Bool

    init(locale: String?) {
        let raw = locale.flatMap { $0.isEmpty ? nil : $0 } ?? Locale.current.identifier
        isZh = raw.lowercased().hasPrefix("zh")
    }

    var pinOn: String { isZh ? "置顶悬浮" : "Pin on top" }
    var pinned: String { isZh ? "已置顶" : "Pinned" }
    var openDeck: String { isZh ? "打开面板" : "Open Deck" }
    var rescan: String { isZh ? "重新扫描" : "Rescan" }
    var hide: String { isZh ? "隐藏" : "Hide" }
    var quit: String { isZh ? "退出" : "Quit" }
    var doing: String { "DOING" }
    var waiting: String { "WAITING" }
    var hitLimit: String { "HITLIMIT" }
    var updatedJustNow: String { isZh ? "刚刚更新" : "Updated just now" }
    var deltaLabel: String { isZh ? "较7日均" : "vs 7-day avg" }
    var waitingForState: String {
        isZh ? "等待 Obsidian Spiral Day 写入菜单栏快照…" : "Waiting for Obsidian Spiral Day to write a menu bar snapshot…"
    }
    var noSessions: String { isZh ? "今日暂无活跃会话" : "No active sessions today" }

    func staleSnapshot(minutes: Int) -> String {
        isZh
            ? "Obsidian 未运行 · 显示上次快照 (\(minutes)m 前)"
            : "Obsidian not running · showing last snapshot (\(minutes)m ago)"
    }

    func sessions(_ count: Int) -> String {
        isZh ? "\(count) 会话" : "\(count) sessions"
    }

    func runsWaits(runs: Int, waits: Int) -> String {
        isZh ? "\(runs)跑 \(waits)等" : "\(runs) run \(waits) wait"
    }

    func statusLabel(_ status: String) -> String {
        switch status {
        case "running": return isZh ? "运行中" : "running"
        case "waiting-reply": return isZh ? "等你回复" : "waiting"
        case "rate-limited": return isZh ? "限流" : "rate-limited"
        case "unclaimed": return isZh ? "未归属" : "unclaimed"
        case "completed": return isZh ? "已完成" : "completed"
        case "error": return isZh ? "出错" : "error"
        default: return status
        }
    }
}

enum MenubarStatusTitle {
    static func make(for state: MenubarState?) -> String {
        guard let state, state.todayDurationMinutes > 0 else { return "🤖 Spiral Day" }
        let l10n = L10n(locale: state.locale)
        var parts = ["🤖", formatMenubarDuration(state.todayDurationMinutes)]
        if state.waitingCount > 0 {
            parts.append("· \(state.waitingCount)✋")
        } else if let hitLimit = state.hitLimitCount, hitLimit > 0 {
            parts.append("· \(hitLimit)◔")
        } else if state.doingCount > 0 {
            parts.append(l10n.isZh ? "· \(state.doingCount)跑" : "· \(state.doingCount) run")
        }
        return parts.joined(separator: " ")
    }
}

// MARK: - Colors

extension Color {
    init(menubarHex hex: String?, fallback: Color = Color.secondary) {
        guard let hex else {
            self = fallback
            return
        }
        let cleaned = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        guard cleaned.count == 6, let value = UInt64(cleaned, radix: 16) else {
            self = fallback
            return
        }
        self.init(
            .sRGB,
            red: Double((value >> 16) & 0xFF) / 255.0,
            green: Double((value >> 8) & 0xFF) / 255.0,
            blue: Double(value & 0xFF) / 255.0,
            opacity: 1.0
        )
    }
}

// MARK: - State store (directory watcher + bounded, symlink-safe reads)

final class MenubarStateStore: ObservableObject {
    @Published private(set) var state: MenubarState?
    @Published var isPinned = false
    @Published private(set) var clock = Date()
    @Published private(set) var updatedAtDate: Date?

    private let directoryURL: URL
    private let stateURL: URL
    private let maxStateBytes = 2 * 1024 * 1024
    private let watchQueue = DispatchQueue(label: "dev.spiralday.menubar.watch", qos: .utility)
    private var directorySource: DispatchSourceFileSystemObject?
    private var fallbackTimer: Timer?

    init() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        self.directoryURL = home.appendingPathComponent(".spiral-day", isDirectory: true)
        self.stateURL = directoryURL.appendingPathComponent("menubar-state.json")
        reload()
        startWatchingDirectory()
        fallbackTimer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { [weak self] _ in
            self?.tick()
        }
    }

    deinit {
        fallbackTimer?.invalidate()
        directorySource?.cancel()
    }

    func refresh() {
        clock = Date()
        startWatchingDirectory()
        reload()
    }

    func stop() {
        fallbackTimer?.invalidate()
        fallbackTimer = nil
        stopWatchingDirectory()
    }

    func reload() {
        guard let data = readBoundedStateFile(),
              let decoded = try? JSONDecoder().decode(MenubarState.self, from: data) else {
            return
        }
        let updated = Self.parseTimestamp(decoded.updatedAt) ?? Date()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.state = decoded
            self.updatedAtDate = updated
            self.clock = Date()
        }
    }

    func openDeepLink(_ raw: String) {
        guard let validated = Self.validateDeepLink(raw),
              let url = URL(string: validated) else {
            return
        }
        NSWorkspace.shared.open(url)
    }

    func actionDeepLink(_ action: String) -> String {
        var components = URLComponents()
        components.scheme = "obsidian"
        components.host = "spiral-day"
        var items: [URLQueryItem] = []
        if let vault = state?.vaultName, !vault.isEmpty {
            items.append(URLQueryItem(name: "vault", value: vault))
        }
        items.append(URLQueryItem(name: "action", value: action))
        components.queryItems = items
        return components.string ?? "obsidian://spiral-day?action=\(action)"
    }

    // MARK: Watcher lifecycle

    private func tick() {
        clock = Date()
        if directorySource == nil {
            startWatchingDirectory()
            reload()
        }
    }

    private func startWatchingDirectory() {
        guard directorySource == nil else { return }
        let fd = open(directoryURL.path, O_EVTONLY)
        guard fd >= 0 else { return }
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .delete, .rename],
            queue: watchQueue
        )
        source.setEventHandler { [weak self] in
            guard let self else { return }
            if !FileManager.default.fileExists(atPath: self.directoryURL.path) {
                DispatchQueue.main.async { [weak self] in
                    self?.stopWatchingDirectory()
                }
                return
            }
            self.reload()
        }
        source.setCancelHandler {
            close(fd)
        }
        directorySource = source
        source.resume()
    }

    private func stopWatchingDirectory() {
        guard let source = directorySource else { return }
        directorySource = nil
        source.cancel()
    }

    // MARK: Safe file read

    private func readBoundedStateFile() -> Data? {
        let fd = open(stateURL.path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0 else { return nil }
        guard (info.st_mode & S_IFMT) == S_IFREG else { return nil }
        guard info.st_size > 0, info.st_size <= Int64(maxStateBytes) else { return nil }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        do {
            guard let data = try handle.read(upToCount: maxStateBytes + 1) else { return nil }
            guard data.count <= maxStateBytes else { return nil }
            return data
        } catch {
            return nil
        }
    }

    private static func parseTimestamp(_ raw: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: raw) { return date }
        return ISO8601DateFormatter().date(from: raw)
    }

    // MARK: Deep-link validation

    private static let allowedActions: Set<String> = [
        "open-deck", "rescan", "open-dashboard", "open-workbench", "jump", "focus-session",
    ]

    static func validateDeepLink(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains(where: { $0.isWhitespace }),
              let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "obsidian",
              components.host?.lowercased() == "spiral-day" else {
            return nil
        }
        var params: [String: String] = [:]
        for item in components.queryItems ?? [] {
            params[item.name] = item.value ?? ""
        }
        guard let action = params["action"]?.lowercased(), allowedActions.contains(action) else {
            return nil
        }
        for key in ["file", "sessionId"] {
            if let value = params[key], !isSafeQueryValue(value) { return nil }
        }
        if let file = params["file"], !file.isEmpty {
            if file.hasPrefix("/") || file.hasPrefix("\\") { return nil }
            if file.range(of: #"^[A-Za-z]:"#, options: .regularExpression) != nil { return nil }
        }
        if let line = params["line"], !line.isEmpty {
            guard line.allSatisfy({ $0.isNumber }), UInt64(line) != nil else { return nil }
        }
        if action == "focus-session" {
            guard let sessionId = params["sessionId"], isValidSessionId(sessionId) else { return nil }
        }
        return trimmed
    }

    private static func isSafeQueryValue(_ value: String) -> Bool {
        guard !value.contains("..") else { return false }
        return !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    private static func isValidSessionId(_ value: String) -> Bool {
        guard (1...128).contains(value.count), !value.contains("..") else { return false }
        let allowed = CharacterSet(
            charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:@/-"
        )
        return value.unicodeScalars.allSatisfy { allowed.contains($0) }
    }
}

// MARK: - Hover highlight

/// AppKit-backed hover highlight so the card keeps its warm macOS feel without
/// SwiftUI state (and compiles with a bare Command Line Tools `swiftc`).
struct HoverHighlightBackground: NSViewRepresentable {
    final class HoverView: NSView {
        private var trackingArea: NSTrackingArea?

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.cornerRadius = 8
            layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.03).cgColor
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) is not supported")
        }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let trackingArea {
                removeTrackingArea(trackingArea)
            }
            let area = NSTrackingArea(
                rect: bounds,
                options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                owner: self,
                userInfo: nil
            )
            addTrackingArea(area)
            trackingArea = area
        }

        override func mouseEntered(with event: NSEvent) {
            layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.09).cgColor
        }

        override func mouseExited(with event: NSEvent) {
            layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.03).cgColor
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.03).cgColor
        }
    }

    func makeNSView(context: Context) -> HoverView {
        HoverView()
    }

    func updateNSView(_ nsView: HoverView, context: Context) {}
}

// MARK: - Popover UI

struct MenubarPopoverView: View {
    @ObservedObject var store: MenubarStateStore
    var onPinChanged: (Bool) -> Void
    var onHide: () -> Void

    private let pillColumns = [
        GridItem(.flexible(), spacing: 6),
        GridItem(.flexible(), spacing: 6),
    ]

    private var l10n: L10n { L10n(locale: store.state?.locale) }

    private var isFresh: Bool {
        guard let updated = store.updatedAtDate else { return false }
        return store.clock.timeIntervalSince(updated) <= 90
    }

    private var staleMinutes: Int {
        guard let updated = store.updatedAtDate else { return 1 }
        return max(1, Int(store.clock.timeIntervalSince(updated) / 60))
    }

    private var sessionListHeight: CGFloat {
        let visible = min(max(store.state?.sessions.count ?? 1, 1), 5)
        return CGFloat(visible) * 48
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if let state = store.state {
                statusStrip(state)
                freshness
                agentGrid(state)
                sessionList(state)
            } else {
                Text(l10n.waitingForState)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
            }
            Divider()
            footer
        }
        .padding(12)
        .frame(width: 380)
        .background(.ultraThinMaterial)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 8) {
            if let state = store.state {
                Text("🤖 \(formatMenubarDuration(state.todayDurationMinutes)) · \(formatMenubarTokens(state.todayTokens)) tok · \(l10n.sessions(state.sessionCount))")
                    .font(Font.system(size: 15, weight: .semibold).monospacedDigit())
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                if let delta = state.delta7dPercent {
                    Text("\(l10n.deltaLabel) \(delta >= 0 ? "+" : "")\(delta)%")
                        .font(Font.system(size: 10, weight: .semibold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule().fill((delta >= 0 ? Color.green : Color.orange).opacity(0.16))
                        )
                        .foregroundStyle(delta >= 0 ? Color.green : Color.orange)
                        .fixedSize()
                }
            } else {
                Text("🤖 Spiral Day")
                    .font(.system(size: 15, weight: .semibold))
            }
            Spacer(minLength: 4)
            Button(store.isPinned ? "📌 \(l10n.pinned)" : "📌 \(l10n.pinOn)") {
                store.isPinned.toggle()
                onPinChanged(store.isPinned)
            }
            .buttonStyle(.plain)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(store.isPinned ? Color.accentColor : Color.secondary)
            .fixedSize()
        }
    }

    private func statusStrip(_ state: MenubarState) -> some View {
        HStack(spacing: 6) {
            statusPill(l10n.doing, value: state.doingCount, color: .blue)
            statusPill(l10n.waiting, value: state.waitingCount, color: .orange)
            if let hitLimit = state.hitLimitCount, hitLimit > 0 {
                statusPill(l10n.hitLimit, value: hitLimit, color: Color(red: 0.88, green: 0.11, blue: 0.28))
            }
            Spacer(minLength: 0)
        }
    }

    private func statusPill(_ label: String, value: Int, color: Color) -> some View {
        Text("\(label) \(value)")
            .font(Font.system(size: 10, weight: .bold).monospacedDigit())
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Capsule().fill(color.opacity(0.16)))
            .foregroundStyle(color)
    }

    @ViewBuilder
    private var freshness: some View {
        if isFresh {
            HStack(spacing: 5) {
                Circle()
                    .fill(Color.green)
                    .frame(width: 6, height: 6)
                Text(l10n.updatedJustNow)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
            }
        } else {
            HStack(spacing: 5) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 9))
                Text(l10n.staleSnapshot(minutes: staleMinutes))
                    .font(.system(size: 10, weight: .medium))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Spacer(minLength: 0)
            }
            .foregroundStyle(Color.orange)
            .padding(.horizontal, 7)
            .padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.orange.opacity(0.12)))
        }
    }

    @ViewBuilder
    private func agentGrid(_ state: MenubarState) -> some View {
        if !state.agentPills.isEmpty {
            LazyVGrid(columns: pillColumns, alignment: .leading, spacing: 6) {
                ForEach(state.agentPills.prefix(8)) { pill in
                    agentPill(pill)
                }
            }
        }
    }

    private func agentPill(_ pill: MenubarAgentPill) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(Color(menubarHex: pill.colorHex ?? menubarProviderColorHex(pill.provider)))
                .frame(width: 7, height: 7)
            Text(menubarProviderLabel(pill.provider, displayName: pill.displayName))
                .font(.system(size: 10, weight: .semibold))
                .lineLimit(1)
            Text("· \(formatMenubarDuration(pill.activeMinutes))")
                .font(Font.system(size: 10).monospacedDigit())
                .foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Text(l10n.runsWaits(runs: pill.doingCount, waits: pill.waitingCount))
                .font(Font.system(size: 9).monospacedDigit())
                .foregroundStyle(.secondary)
                .fixedSize()
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(RoundedRectangle(cornerRadius: 7).fill(Color.primary.opacity(0.05)))
    }

    @ViewBuilder
    private func sessionList(_ state: MenubarState) -> some View {
        if state.sessions.isEmpty {
            Text(l10n.noSessions)
                .font(.system(size: 10))
                .foregroundStyle(.secondary)
                .padding(.vertical, 4)
        } else {
            ScrollView(.vertical, showsIndicators: true) {
                VStack(spacing: 4) {
                    ForEach(state.sessions.prefix(12)) { session in
                        SessionCardView(session: session, l10n: l10n) {
                            store.openDeepLink(session.deepLink)
                        }
                    }
                }
            }
            .frame(height: sessionListHeight)
        }
    }

    private var footer: some View {
        HStack(spacing: 10) {
            Button(l10n.openDeck) {
                store.openDeepLink(store.actionDeepLink("open-deck"))
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)

            Button(l10n.rescan) {
                store.openDeepLink(store.actionDeepLink("rescan"))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)

            Button(l10n.hide) {
                onHide()
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)

            Spacer(minLength: 0)

            Button(l10n.quit) {
                NSApp.terminate(nil)
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
        }
        .font(.system(size: 10, weight: .medium))
    }
}

struct SessionCardView: View {
    let session: MenubarSessionEntry
    let l10n: L10n
    let onOpen: () -> Void

    private var actionText: String {
        if let current = session.currentAction?.trimmingCharacters(in: .whitespacesAndNewlines),
           !current.isEmpty {
            return current
        }
        if let tool = session.pendingApprovalTool?.trimmingCharacters(in: .whitespacesAndNewlines),
           !tool.isEmpty {
            return "NEEDOK \(tool)"
        }
        return l10n.statusLabel(session.status)
    }

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .center, spacing: 7) {
                Circle()
                    .fill(Color(menubarHex: menubarProviderColorHex(session.provider)))
                    .frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 1) {
                    Text(session.title)
                        .font(.system(size: 11, weight: .semibold))
                        .lineLimit(1)
                    Text("\(menubarProviderLabel(session.provider, displayName: nil)) · \(session.project) · \(actionText)")
                        .font(.system(size: 9))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text(formatMenubarTokens(session.tokens))
                    .font(Font.system(size: 10, weight: .medium).monospacedDigit())
                    .foregroundStyle(.secondary)
                    .fixedSize()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(HoverHighlightBackground())
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - App lifecycle

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var popover = NSPopover()
    private let store = MenubarStateStore()
    private var stateCancellable: AnyCancellable?

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            button.title = "🤖 Spiral Day"
            button.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)
            button.target = self
            button.action = #selector(togglePopover)
        }

        popover.behavior = .semitransient
        popover.animates = true
        popover.contentViewController = NSHostingController(
            rootView: MenubarPopoverView(
                store: store,
                onPinChanged: { [weak self] pinned in
                    self?.popover.behavior = pinned ? .applicationDefined : .semitransient
                },
                onHide: { [weak self] in
                    self?.popover.performClose(nil)
                }
            )
        )

        stateCancellable = store.$state
            .receive(on: RunLoop.main)
            .sink { [weak self] state in
                self?.updateStatusTitle(state)
            }
        updateStatusTitle(store.state)
    }

    private func updateStatusTitle(_ state: MenubarState?) {
        statusItem.button?.title = MenubarStatusTitle.make(for: state)
    }

    @objc private func togglePopover() {
        guard let button = statusItem.button else { return }
        if popover.isShown {
            popover.performClose(nil)
            return
        }
        store.refresh()
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stateCancellable?.cancel()
        stateCancellable = nil
        store.stop()
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
