import AppKit
import SwiftUI

@MainActor
final class AboutWindow: NSPanel {
    static func title(for model: DesktopModel) -> String {
        model.text("About MacBetter", "关于 MacBetter", "MacBetter について")
    }

    init(model: DesktopModel) {
        super.init(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        titleVisibility = .hidden
        title = Self.title(for: model)
        let hosting = NSHostingView(rootView: AboutView(model: model) { [weak self] in
            self?.title = Self.title(for: model)
        })
        contentView = hosting
        setContentSize(hosting.fittingSize)
        center()
    }

    override func cancelOperation(_ sender: Any?) {
        if attachedSheet == nil { performClose(sender) }
        else { super.cancelOperation(sender) }
    }
}

struct AboutVersion {
    let version: String
    let build: String?

    init?(version: String?, build: String?) {
        let short = version?.trimmingCharacters(in: .whitespacesAndNewlines)
        let build = build?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let version = [short, build].compactMap({ $0 }).first(where: { !$0.isEmpty }) else { return nil }
        self.version = version
        self.build = build.flatMap { $0.isEmpty || $0 == version ? nil : $0 }
    }

    var number: String { build.map { "\(version) (\($0))" } ?? version }
    var clipboard: String { "MacBetter \(number)" }
}

private struct AboutView: View {
    @ObservedObject var model: DesktopModel
    let languageChanged: () -> Void
    @State private var showingLicenses = false
    @State private var copied = false

    private let version = AboutVersion(
        version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
        build: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
    )

    var body: some View {
        VStack(spacing: 15) {
            VStack(spacing: 6) {
                Image(nsImage: NSApp.applicationIconImage)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 64, height: 64)
                    .accessibilityHidden(true)
                Text("MacBetter")
                    .font(.system(size: 24, weight: .semibold))
                    .accessibilityAddTraits(.isHeader)
                if let version {
                    versionRow(version)
                }
            }

            Text(model.text(
                "Find free, open-source Mac apps and check for updates.",
                "发现免费开源的 Mac 软件，查看可用更新。",
                "無料のオープンソース Mac アプリを探し、更新を確認できます。"
            ))
            .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 14) {
                Link(model.text("Website", "官网", "公式サイト"), destination: model.website)
                Link(model.text("Source Code", "源代码", "ソースコード"),
                     destination: URL(string: "https://github.com/\(DesktopModel.repository)")!)
                Link(model.text("Report an Issue", "报告问题", "問題を報告"),
                     destination: URL(string: "https://github.com/\(DesktopModel.repository)/issues/new/choose")!)
            }

            HStack(spacing: 12) {
                HStack(spacing: 4) {
                    Text(model.text("Developed by", "开发者", "開発"))
                        .foregroundStyle(.secondary)
                    Link("ixiehao", destination: URL(string: "https://github.com/ixiehao")!)
                }
                Button(model.text("Licenses & Credits", "许可与致谢", "ライセンスと謝辞")) {
                    showingLicenses = true
                }
                .buttonStyle(.link)
            }
            .font(.caption)
        }
        .font(.callout)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .frame(width: 360, height: 262)
        .sheet(isPresented: $showingLicenses) { AboutLicensesView(model: model) }
        .onChange(of: model.language) { _ in languageChanged() }
    }

    private func versionRow(_ version: AboutVersion) -> some View {
        let copyLabel = model.text("Copy Version", "复制版本", "バージョンをコピー")
        let copiedLabel = model.text("Copied", "已复制", "コピー済み")
        return HStack(spacing: 8) {
            Text(model.text("Version \(version.number)", "版本 \(version.number)", "バージョン \(version.number)"))
                .foregroundStyle(.secondary)
                .monospacedDigit()
            Button(copied ? copiedLabel : copyLabel) {
                let pasteboard = NSPasteboard.general
                pasteboard.clearContents()
                copied = pasteboard.setString(version.clipboard, forType: .string)
            }
            .controlSize(.small)
            .keyboardShortcut("c", modifiers: .command)
            .disabled(showingLicenses)
            .accessibilityLabel(copyLabel)
            .accessibilityValue(copied ? copiedLabel : "")
        }
        .task(id: copied) {
            if copied, (try? await Task.sleep(nanoseconds: 1_800_000_000)) != nil {
                copied = false
            }
        }
    }
}

private struct AboutLicensesView: View {
    private enum Notice: String, CaseIterable {
        case macBetter = "MacBetter"
        case tabler = "Tabler Icons"

        var text: String? {
            let filename = self == .macBetter ? "LICENSE" : "TABLER-ICONS-LICENSE.md"
            guard let url = Bundle.main.url(forResource: filename, withExtension: nil),
                  let document = try? String(contentsOf: url, encoding: .utf8) else { return nil }
            // The Tabler resource starts with documentation for the website.
            let start = self == .tabler ? document.range(of: "Copyright (c)")?.lowerBound : nil
            return document[(start ?? document.startIndex)...]
                .components(separatedBy: "\n\n")
                .map { $0.split(separator: "\n").joined(separator: " ") }
                .joined(separator: "\n\n")
        }
    }

    @ObservedObject var model: DesktopModel
    @State private var notice = Notice.macBetter
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(model.text("Licenses & Credits", "许可与致谢", "ライセンスと謝辞"))
                .font(.title2.bold())
                .accessibilityAddTraits(.isHeader)

            Picker(model.text("License Text", "许可文本", "ライセンス本文"), selection: $notice) {
                ForEach(Notice.allCases, id: \.self) { notice in
                    Text("\(notice.rawValue) · MIT").tag(notice)
                }
            }
            .labelsHidden()
            .pickerStyle(.segmented)

            ScrollView {
                Text(verbatim: notice.text ?? model.text(
                    "The license text is missing from this app bundle.",
                    "此应用包缺少许可文本。",
                    "このアプリにはライセンス本文が含まれていません。"
                ))
                .font(.callout)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
            }
            .id(notice)
            .frame(height: 200)
            .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 6))

            Text(model.text(
                "Catalog app icons belong to their respective owners.",
                "目录中各软件的图标归各自权利人所有。",
                "掲載アプリのアイコンは各権利者に帰属します。"
            ))
            .font(.caption)
            .foregroundStyle(.secondary)

            Button(model.text("Done", "完成", "完了")) { dismiss() }
                .keyboardShortcut(.cancelAction)
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(22)
        .frame(width: 410, alignment: .leading)
    }
}
