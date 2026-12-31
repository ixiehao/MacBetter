import XCTest
@testable import MacBetter

final class AboutVersionTests: XCTestCase {
    func testCopiesOnlyProductVersionAndDistinctBuild() {
        XCTAssertEqual(AboutVersion(version: "0.2.0", build: "7")?.clipboard, "MacBetter 0.2.0 (7)")
        XCTAssertEqual(AboutVersion(version: "0.2.0", build: "0.2.0")?.clipboard, "MacBetter 0.2.0")
        XCTAssertEqual(AboutVersion(version: "0.2.0", build: nil)?.clipboard, "MacBetter 0.2.0")
    }

    func testFallsBackToBuildOnlyWhenVersionIsMissing() {
        XCTAssertEqual(AboutVersion(version: " ", build: " 7 ")?.clipboard, "MacBetter 7")
        XCTAssertNil(AboutVersion(version: nil, build: " "))
    }
}
