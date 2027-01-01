#!/usr/bin/env python3
"""Inspect official Mac package metadata without installing or executing its code."""

import argparse
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile


MACHO_MAGIC = {
    bytes.fromhex(value)
    for value in ("feedface", "cefaedfe", "feedfacf", "cffaedfe",
                  "cafebabe", "bebafeca", "cafebabf", "bfbafeca")
}
PLIST_LIMIT = 4 * 1024 * 1024


def tool(args, timeout=25):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout,
                          stdin=subprocess.DEVNULL, check=True).stdout


def parse_build(text):
    built = re.search(r"\bcmd LC_BUILD_VERSION\b.*?\bplatform\s+(\S+)\s*\n\s*minos\s+([\d.]+)", text, re.S)
    if built:
        return {"platform": built.group(1), "minimum": built.group(2)}
    legacy = re.search(r"\bcmd LC_VERSION_MIN_MACOSX\b.*?\bversion\s+([\d.]+)", text, re.S)
    if legacy:
        return {"platform": "MACOS", "minimum": legacy.group(1)}
    return {"platform": None, "minimum": None}


def binary_slices(path):
    try:
        architectures = tool(["lipo", "-archs", str(path)]).strip().split()
    except (subprocess.SubprocessError, OSError):
        return None  # For example, Java class files have the same magic as fat Mach-O.
    result = {}
    for arch in architectures:
        if not re.fullmatch(r"[A-Za-z0-9_]+", arch):
            raise ValueError("Unexpected Mach-O architecture")
        try:
            result[arch] = parse_build(tool(["vtool", "-arch", arch, "-show-build", str(path)]))
        except (subprocess.SubprocessError, OSError):
            result[arch] = {"platform": None, "minimum": None}
    return result


def classify_path(name):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts:
        return None
    parts = path.parts
    for i, part in enumerate(parts):
        if part.lower().endswith(".app"):
            return "/".join(parts[:i+1]), "/".join(parts[i+1:])
    return "(standalone)", str(path)


class Inspector:
    def __init__(self, temp, max_binary_bytes, max_binaries):
        self.temp = Path(temp)
        self.max_binary_bytes = max_binary_bytes
        self.max_binaries = max_binaries
        self.bundles = {}
        self.skipped = []
        self.count = 0
        self.attempts = 0

    def bundle(self, name):
        return self.bundles.setdefault(name, {"name": name, "plist": None, "binaries": []})

    def inspect_stream(self, name, size, stream):
        group = classify_path(name)
        if group is None:
            self.skipped.append({"path": name, "reason": "unsafe archive member path"})
            return
        bundle, relative = group
        if relative == "Contents/Info.plist":
            if size > PLIST_LIMIT:
                self.skipped.append({"path": name, "reason": "Info.plist exceeds size limit"})
                return
            try:
                info = plistlib.loads(stream.read(PLIST_LIMIT+1))
                self.bundle(bundle)["plist"] = {
                    "version": info.get("CFBundleShortVersionString"),
                    "build": info.get("CFBundleVersion"),
                    "executable": info.get("CFBundleExecutable"),
                    "minimum": info.get("LSMinimumSystemVersion"),
                    "minimumByArchitecture": info.get("LSMinimumSystemVersionByArchitecture")
                }
            except (plistlib.InvalidFileException, ValueError, TypeError):
                self.skipped.append({"path": name, "reason": "invalid application Info.plist"})
            return
        prefix = stream.read(4)
        if prefix not in MACHO_MAGIC:
            return
        if size > self.max_binary_bytes or self.attempts >= self.max_binaries:
            self.skipped.append({"path": name, "reason": "static inspection budget exceeded"})
            return
        self.attempts += 1
        # Use a private temporary filename, never an archive-controlled extraction path.
        temp = self.temp / "candidate"
        try:
            with temp.open("wb") as out:
                out.write(prefix)
                remaining = size - len(prefix)
                while remaining > 0:
                    data = stream.read(min(remaining, 1024 * 1024))
                    if not data:
                        raise ValueError("Truncated Mach-O archive member")
                    out.write(data)
                    remaining -= len(data)
            slices = binary_slices(temp)
            if slices:
                self.count += 1
                self.bundle(bundle)["binaries"].append({"path": relative, "slices": slices})
            else:
                self.skipped.append({"path": name, "reason": "Mach-O-like header but no readable architecture"})
        finally:
            temp.unlink(missing_ok=True)

    def inspect_directory(self, directory, prefix=""):
        for root, dirs, files in os.walk(directory, followlinks=False):
            dirs[:] = [name for name in dirs if not (Path(root) / name).is_symlink()]
            for filename in files:
                path = Path(root) / filename
                if path.is_symlink() or not path.is_file():
                    continue
                name = prefix + path.relative_to(directory).as_posix()
                with path.open("rb") as stream:
                    self.inspect_stream(name, path.stat().st_size, stream)

    def inspect_zip(self, archive):
        with zipfile.ZipFile(archive) as zipped:
            for member in zipped.infolist():
                if not member.is_dir() and not stat.S_ISLNK(member.external_attr >> 16):
                    with zipped.open(member) as stream:
                        self.inspect_stream(member.filename, member.file_size, stream)

    def inspect_tar(self, archive):
        with tarfile.open(archive, "r|*") as tar:
            for member in tar:
                if member.isfile():
                    with tar.extractfile(member) as stream:
                        self.inspect_stream(member.name, member.size, stream)

    def inspect_dmg(self, archive):
        mount = Path(tempfile.mkdtemp(prefix="macbetter-release-mount-"))
        try:
            tool(["hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen",
                  "-mountpoint", str(mount), "-plist", str(archive)], timeout=90)
            if not os.path.ismount(mount):
                raise RuntimeError("DMG did not mount at the private read-only mount point")
            self.inspect_directory(mount)
        finally:
            if os.path.ismount(mount):
                # No forced detach and never remove a mounted directory.
                tool(["hdiutil", "detach", str(mount)], timeout=30)
            if not os.path.ismount(mount):
                mount.rmdir()

    def report(self):
        for bundle in self.bundles.values():
            plist = bundle["plist"] or {}
            name = plist.get("executable")
            bundle["mainExecutable"] = next(
                (binary for binary in bundle["binaries"] if binary["path"] == f"Contents/MacOS/{name}"), None)
            maximums = {}
            for binary in bundle["binaries"]:
                for arch, fact in binary["slices"].items():
                    minimum = fact["minimum"]
                    if fact["platform"] != "MACOS" or not minimum:
                        continue
                    key = lambda version: tuple(int(part) for part in version.split("."))
                    if arch not in maximums or key(minimum) > key(maximums[arch]["minimum"]):
                        maximums[arch] = {"minimum": minimum, "path": binary["path"]}
            bundle["highestDeclaredMinimumByArchitecture"] = maximums
        return {"bundles": list(self.bundles.values()), "inspectedMachO": self.count, "skipped": self.skipped,
                "note": "Static metadata only. Optional helpers or codecs can raise a bundle-wide maximum without raising startup requirements. No app was installed or executed."}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path, help="Local .app, read-only .dmg, ZIP, tar archive, or Mach-O file")
    parser.add_argument("--output", type=Path, help="JSON output file (default stdout)")
    parser.add_argument("--max-binary-mib", type=int, default=512)
    parser.add_argument("--max-binaries", type=int, default=600)
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("Mach-O package inspection requires macOS and its lipo/vtool tools")
    if args.max_binary_mib < 1 or args.max_binaries < 1:
        parser.error("Inspection limits must be positive")
    source = args.package.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="macbetter-release-inspection-") as temp:
        inspector = Inspector(temp, args.max_binary_mib * 1024 * 1024, args.max_binaries)
        name = source.name.lower()
        if source.is_dir() and name.endswith(".app"):
            inspector.inspect_directory(source, source.name + "/")
        elif name.endswith(".dmg"):
            inspector.inspect_dmg(source)
        elif zipfile.is_zipfile(source):
            inspector.inspect_zip(source)
        elif name.endswith((".tar", ".tar.gz", ".tar.xz", ".tar.bz2", ".tgz", ".tbz2")):
            inspector.inspect_tar(source)
        elif source.is_file():
            with source.open("rb") as stream:
                inspector.inspect_stream(source.name, source.stat().st_size, stream)
        else:
            parser.error("Unsupported package type")
        report = inspector.report()
    report["package"] = source.name
    text = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding="utf-8")
    else:
        print(text, end="")
    return 0 if report["inspectedMachO"] else 1


if __name__ == "__main__":
    sys.exit(main())
