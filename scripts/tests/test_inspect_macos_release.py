import importlib.util
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location(
    "package_inspector", Path(__file__).resolve().parents[1] / "inspect-macos-release.py")
inspector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inspector)


class PackageInspectorTests(unittest.TestCase):
    def test_macho_minimum_formats(self):
        self.assertEqual(inspector.parse_build("cmd LC_BUILD_VERSION\n platform MACOS\n minos 15.2\n sdk 26.0"),
                         {"platform": "MACOS", "minimum": "15.2"})
        self.assertEqual(inspector.parse_build("cmd LC_VERSION_MIN_MACOSX\n cmdsize 16\n version 10.13.4\n sdk 12.0"),
                         {"platform": "MACOS", "minimum": "10.13.4"})
        self.assertEqual(inspector.parse_build("cmd LC_BUILD_VERSION\n platform IOS\n minos 18.0"),
                         {"platform": "IOS", "minimum": "18.0"})
        self.assertIsNone(inspector.classify_path("../outside"))
        self.assertIsNone(inspector.classify_path("/outside"))

    def test_archive_reads_binaries_without_extracting_archive_paths(self):
        magic = bytes.fromhex("cffaedfe")
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            archive = base / "example.zip"
            with zipfile.ZipFile(archive, "w") as zipped:
                zipped.writestr("Example.app/Contents/Info.plist", plistlib.dumps({
                    "CFBundleShortVersionString": "2.0.0", "CFBundleExecutable": "Example",
                    "LSMinimumSystemVersion": "12"
                }))
                zipped.writestr("Example.app/Contents/MacOS/Example", magic + b"main")
                zipped.writestr("Example.app/Contents/Frameworks/helper.dylib", magic + b"helper")
                zipped.writestr("../escape", magic + b"bad")
            checked = [
                {"arm64": {"platform": "MACOS", "minimum": "12.0"},
                 "x86_64": {"platform": "MACOS", "minimum": "12.0"}},
                {"arm64": {"platform": "MACOS", "minimum": "14.0"}}
            ]
            with patch.object(inspector, "binary_slices", side_effect=checked):
                scan = inspector.Inspector(base, 1024, 10)
                scan.inspect_zip(archive)
                report = scan.report()
            self.assertEqual(report["inspectedMachO"], 2)
            bundle = report["bundles"][0]
            self.assertEqual(bundle["plist"]["version"], "2.0.0")
            self.assertEqual(bundle["mainExecutable"]["slices"]["x86_64"]["minimum"], "12.0")
            self.assertEqual(bundle["highestDeclaredMinimumByArchitecture"]["arm64"]["minimum"], "14.0")
            self.assertEqual(report["skipped"][0]["reason"], "unsafe archive member path")
            self.assertFalse((base / "candidate").exists())
            self.assertFalse((base.parent / "escape").exists())

    def test_static_budget_is_reported(self):
        import io
        with tempfile.TemporaryDirectory() as temporary:
            scan = inspector.Inspector(temporary, 4, 1)
            scan.inspect_stream("large", 100, io.BytesIO(bytes.fromhex("cffaedfe")))
            self.assertEqual(scan.report()["inspectedMachO"], 0)
            self.assertEqual(scan.report()["skipped"][0]["reason"], "static inspection budget exceeded")


if __name__ == "__main__":
    unittest.main()
