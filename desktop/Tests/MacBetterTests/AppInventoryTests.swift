import Foundation
import XCTest
@testable import MacBetter

final class AppInventoryTests: XCTestCase {
    @MainActor
    func testRefreshReadsVersionFromReplacementAtSamePath() async throws {
        let files = FileManager.default
        let fixture = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? files.removeItem(at: fixture) }
        let applications = fixture.appendingPathComponent("Applications")
        let installed = applications.appendingPathComponent("ezNTFS.app")
        let replacement = fixture.appendingPathComponent("Replacement.app")
        let backup = fixture.appendingPathComponent("Backup.app")
        try writeApp(at: installed, version: "0.4.9")
        try writeApp(at: replacement, version: "0.5.1")

        // Reproduce the process-level Bundle cache already populated by an earlier scan.
        let cachedBundle = try XCTUnwrap(Bundle(url: installed))
        XCTAssertEqual(cachedBundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String, "0.4.9")
        XCTAssertEqual(AppInventory.scan(in: [applications], registered: []).first?.locations.first?.version, "0.4.9")

        try files.moveItem(at: installed, to: backup)
        try files.moveItem(at: replacement, to: installed)
        let result = try XCTUnwrap(AppInventory.scan(in: [applications], registered: [installed, backup]).first)
        XCTAssertEqual(result.id, "ezntfs")
        XCTAssertEqual(result.locations.count, 1)
        let version = try XCTUnwrap(result.locations.first?.version)
        XCTAssertEqual(version, "0.5.1")
        XCTAssertEqual(Version(version), Version("v0.5.1"))
    }

    private func writeApp(at app: URL, version: String) throws {
        let files = FileManager.default
        let contents = app.appendingPathComponent("Contents")
        let binaries = contents.appendingPathComponent("MacOS")
        try files.createDirectory(at: binaries, withIntermediateDirectories: true)
        let executable = binaries.appendingPathComponent("ezNTFS")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: executable)
        try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        let info = [
            "CFBundleIdentifier": "local.ezntfs.app",
            "CFBundlePackageType": "APPL",
            "CFBundleExecutable": "ezNTFS",
            "CFBundleShortVersionString": version
        ]
        try PropertyListSerialization.data(fromPropertyList: info, format: .binary, options: 0)
            .write(to: contents.appendingPathComponent("Info.plist"))
    }
}
