import SwiftUI

@main
struct MacBetterApp: App {
    @StateObject private var model = DesktopModel()
    @State private var aboutWindow: AboutWindow?

    var body: some Scene {
        WindowGroup("MacBetter", id: "main") {
            DesktopWindow(model: model)
                .environment(\.locale, model.language.locale)
                .frame(minWidth: 810, idealWidth: 1120, minHeight: 560, idealHeight: 760)
                .task { await model.start() }
        }
        .windowToolbarStyle(.unifiedCompact)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(replacing: .appInfo) {
                Button(AboutWindow.title(for: model)) {
                    showAbout()
                }
            }
            CommandGroup(after: .textEditing) {
                Button(model.text("Search Catalog", "搜索软件目录", "カタログを検索")) {
                    NotificationCenter.default.post(name: .focusCatalogSearch, object: nil)
                }
                .keyboardShortcut("f")
            }
            CommandMenu(model.text("Language", "语言", "言語")) {
                Picker(model.text("Language", "语言", "言語"), selection: $model.languagePreference) {
                    Text(model.text("Follow System", "跟随系统", "システムに従う")).tag("system")
                    ForEach(Language.allCases, id: \.rawValue) { language in
                        Text(language.name).tag(language.rawValue)
                    }
                }
                .labelsHidden()
            }
            CommandGroup(replacing: .help) {
                Button(model.text("Check for Updates…", "检查更新…", "アップデートを確認…")) {
                    Task { await model.checkClientUpdate(manual: true) }
                }
                Divider()
                Link(model.text("MacBetter Website", "MacBetter 官网", "MacBetter 公式サイト"), destination: model.website)
                Button(model.text("Refresh Catalog", "同步软件目录", "カタログを同期")) {
                    Task { await model.refreshCatalog() }
                }
                .keyboardShortcut("r")
                .disabled(model.catalogState == .refreshing)
                Button(model.text("Check for App Updates…", "检查已安装软件更新…", "インストール済みアプリの更新を確認…")) {
                    NotificationCenter.default.post(name: .showDesktopUpdates, object: nil)
                }
            }
        }
    }

    @MainActor private func showAbout() {
        let window = aboutWindow ?? AboutWindow(model: model)
        aboutWindow = window
        window.makeKeyAndOrderFront(nil)
    }
}

extension Notification.Name {
    static let showDesktopUpdates = Notification.Name("MacBetter.ShowDesktopUpdates")
    static let focusCatalogSearch = Notification.Name("MacBetter.FocusCatalogSearch")
}
