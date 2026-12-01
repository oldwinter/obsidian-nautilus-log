import AppKit
import Foundation
import SwiftUI

struct MenubarAgentPill: Decodable, Identifiable {
    var id: String { provider }
    let provider: String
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
}

struct MenubarState: Decodable {
    let updatedAt: String
    let vaultName: String
    let todayDurationMinutes: Int
    let todayTokens: Int?
    let sessionCount: Int
    let doingCount: Int
    let waitingCount: Int
    let agentPills: [MenubarAgentPill]
    let sessions: [MenubarSessionEntry]
}

final class MenubarStateStore: ObservableObject {
    @Published var state: MenubarState?
    @Published var isPinned: Bool = false
    private var timer: Timer?
    private let stateURL: URL

    init() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        self.stateURL = home.appendingPathComponent(".spiral-day/menubar-state.json")
        reload()
        self.timer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            self?.reload()
        }
    }

    func reload() {
        guard let data = try? Data(contentsOf: stateURL),
              let decoded = try? JSONDecoder().decode(MenubarState.self, from: data) else {
            return
        }
        DispatchQueue.main.async {
            self.state = decoded
        }
    }

    func openDeepLink(_ raw: String) {
        guard let url = URL(string: raw),
              url.scheme?.lowercased() == "obsidian",
              url.host?.lowercased() == "spiral-day" else {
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
}

struct MenubarPopoverView: View {
    @ObservedObject var store: MenubarStateStore
    var onPinChanged: (Bool) -> Void
    var onHide: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(headlineText)
                    .font(.headline)
                Spacer()
                Button(store.isPinned ? "已置顶 · 始终显示" : "置顶悬浮") {
                    store.isPinned.toggle()
                    onPinChanged(store.isPinned)
                }
                .buttonStyle(.bordered)
            }

            if let st = store.state {
                HStack(spacing: 8) {
                    Text("DOING \(st.doingCount)")
                        .font(.caption.bold())
                    Text("WAITING \(st.waitingCount)")
                        .font(.caption.bold())
                    Spacer()
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(st.sessions.prefix(12)) { session in
                            Button(action: { store.openDeepLink(session.deepLink) }) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("[\(session.provider)] \(session.title)")
                                        .font(.subheadline.weight(.medium))
                                    Text("\(session.project) · \(session.status)")
                                        .font(.caption)
                                        .foregroundColor(.secondary)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 240)
            } else {
                Text("等待 Obsidian Spiral Day 写入 ~/.spiral-day/menubar-state.json")
                    .font(.caption)
                    .foregroundColor(.secondary)
            }

            Divider()
            HStack {
                Button("打开面板") { store.openDeepLink(store.actionDeepLink("open-deck")) }
                Button("重新扫描") { store.openDeepLink(store.actionDeepLink("rescan")) }
                Spacer()
                Button("隐藏") { onHide() }
            }
        }
        .padding(12)
        .frame(width: 340)
    }

    private var headlineText: String {
        guard let st = store.state else { return "Spiral Day" }
        let hours = st.todayDurationMinutes / 60
        let mins = st.todayDurationMinutes % 60
        let dur = hours > 0 ? "\(hours)h\(mins)m" : "\(mins)m"
        return "🤖 \(dur) · \(st.sessionCount) 会话"
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var popover = NSPopover()
    private let store = MenubarStateStore()

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "🤖 Spiral Day"
        statusItem.button?.action = #selector(togglePopover)
        statusItem.button?.target = self

        popover.behavior = .transient
        popover.contentViewController = NSHostingController(
            rootView: MenubarPopoverView(
                store: store,
                onPinChanged: { [weak self] pinned in
                    self?.popover.behavior = pinned ? .applicationDefined : .transient
                },
                onHide: { [weak self] in
                    self?.popover.performClose(nil)
                }
            )
        )
    }

    @objc private func togglePopover() {
        guard let button = statusItem.button else { return }
        if popover.isShown {
            popover.performClose(nil)
        } else {
            store.reload()
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
