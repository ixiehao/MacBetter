#!/bin/bash
set -euo pipefail
desktop="$(cd "$(dirname "$0")" && pwd)"
packaging="$desktop/Packaging"
cd "$desktop/dist"

target="${1:-}"
case "$target" in ""|arm64|x86_64) ;; *) echo "Use arm64 or x86_64." >&2; exit 2 ;; esac
app="$PWD/${target:+$target/}MacBetter.app"
info="$app/Contents/Info.plist"
version="$(plutil -extract CFBundleShortVersionString raw "$info")"
minimum="$(plutil -extract LSMinimumSystemVersion raw "$info")"
architectures="$(lipo -archs "$app/Contents/MacOS/MacBetter")"
[[ -z "$target" || "$target" == "$architectures" ]]
case "$architectures" in
    arm64) chip="Apple Silicon" ;;
    x86_64) chip="Intel" ;;
    'arm64 x86_64'|'x86_64 arm64') architectures=universal; chip="Apple Silicon / Intel" ;;
    *) printf 'Unsupported app architecture: %s\n' "$architectures" >&2; exit 1 ;;
esac
official=0
if [[ -n "${DEVELOPER_ID_APPLICATION:-}" || -n "${NOTARYTOOL_PROFILE:-}" ]]; then
    : "${DEVELOPER_ID_APPLICATION:?Set the Developer ID Application identity.}"
    : "${NOTARYTOOL_PROFILE:?Set the notarization Keychain profile.}"
    [[ "$DEVELOPER_ID_APPLICATION" == "Developer ID Application: "* ]]
    official=1
    case "$architectures" in
        arm64) platform=Mac-AppleSilicon ;;
        x86_64) platform=Mac-Intel ;;
        universal) platform=Mac-Universal ;;
    esac
    name="MacBetter-$version-$platform"
else
    name="MacBetter-$version-$architectures"
fi
outputs=("$name.dmg" "$name.dmg.sha256" "$name.zip" "$name.zip.sha256")
for output in "${outputs[@]}"; do
    if [[ -e "$output" || -L "$output" ]]; then
        printf 'Installer output already exists: %s\n' "$output" >&2
        exit 1
    fi
done

python="${MACBETTER_DMG_PYTHON:-$desktop/.build/dmg-tools/bin/python3}"
if ! "$python" -c 'import dmgbuild, ds_store, mac_alias' >/dev/null 2>&1; then
    printf 'Set up the DMG packaging tools described in docs/DESKTOP.md.\n' >&2
    exit 1
fi

stage="$(mktemp -d "$PWD/.disk-image.XXXXXXXX")"
mounted=0
completed=0
if [[ "$official" == 1 ]]; then
    mkdir -p "$PWD/Notary"
    evidence="$(mktemp -d "$PWD/Notary/$name.XXXXXXXX")"
    printf 'Notarization evidence: %s\n' "$evidence"
fi
cleanup() {
    if [[ "$mounted" == 1 ]] && ! hdiutil detach "$stage/mount" >/dev/null; then return; fi
    if [[ "$official" == 1 && "$completed" == 0 ]]; then
        printf 'Preserved release candidate: %s\n' "$stage" >&2
        return
    fi
    rm -rf "$stage"
}
trap cleanup EXIT

notarize() {
    local archive="$1" kind="$2" submission status
    shasum -a 256 "$archive" > "$evidence/$kind-submitted.sha256"
    xcrun notarytool submit "$archive" --keychain-profile "$NOTARYTOOL_PROFILE" --output-format json > "$evidence/$kind-submit.json"
    submission="$(plutil -extract id raw "$evidence/$kind-submit.json")"
    printf 'Submitted %s: %s\n' "$kind" "$submission"
    if ! xcrun notarytool wait "$submission" --keychain-profile "$NOTARYTOOL_PROFILE" --output-format json > "$evidence/$kind-wait.json"; then
        xcrun notarytool info "$submission" --keychain-profile "$NOTARYTOOL_PROFILE" --output-format json > "$evidence/$kind-info.json" || true
        xcrun notarytool log "$submission" --keychain-profile "$NOTARYTOOL_PROFILE" "$evidence/$kind-log.json" || true
        return 1
    fi
    xcrun notarytool log "$submission" --keychain-profile "$NOTARYTOOL_PROFILE" "$evidence/$kind-log.json"
    status="$(plutil -extract status raw "$evidence/$kind-wait.json")"
    [[ "$status" == Accepted ]]
}

codesign --verify --deep --strict --verbose=2 "$app"
if [[ "$official" == 1 ]]; then
    codesign -d --verbose=4 "$app" 2>&1 | grep -Fx "Authority=$DEVELOPER_ID_APPLICATION"
    ditto -c -k --keepParent "$app" "$stage/app-submission.zip"
    notarize "$stage/app-submission.zip" app
    xcrun stapler staple "$app"
    xcrun stapler validate "$app"
    codesign --verify --deep --strict --verbose=2 "$app"
    spctl --assess --type execute --verbose=4 "$app"
fi
mkdir "$stage/mount"
swift -module-cache-path "$desktop/.build/module-cache" \
    "$packaging/create-dmg-background.swift" "$stage/background.png" "$chip" "${minimum%.0}"
PYTHONDONTWRITEBYTECODE=1 "$python" -m dmgbuild -s "$packaging/dmg-layout.py" \
    -D app="$app" -D background="$stage/background.png" "MacBetter $version ($chip)" "$stage/$name.dmg"

if [[ "$official" == 1 ]]; then
    bundle_id="$(plutil -extract CFBundleIdentifier raw "$info")"
    codesign --sign "$DEVELOPER_ID_APPLICATION" --timestamp --identifier "$bundle_id.dmg.$architectures" "$stage/$name.dmg"
    codesign --verify --strict --verbose=2 "$stage/$name.dmg"
    notarize "$stage/$name.dmg" dmg
    xcrun stapler staple "$stage/$name.dmg"
    xcrun stapler validate "$stage/$name.dmg"
    codesign --verify --strict --verbose=2 "$stage/$name.dmg"
    spctl --assess --type open --context context:primary-signature --verbose=4 "$stage/$name.dmg"
fi
hdiutil verify -quiet "$stage/$name.dmg"
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$stage/mount" "$stage/$name.dmg"
mounted=1
PYTHONDONTWRITEBYTECODE=1 "$python" "$packaging/dmg-layout.py" "$stage/mount"
codesign --verify --deep --strict --verbose=2 "$stage/mount/MacBetter.app"
cmp "$app/Contents/MacOS/MacBetter" "$stage/mount/MacBetter.app/Contents/MacOS/MacBetter"
if [[ "$official" == 1 ]]; then
    xcrun stapler validate "$stage/mount/MacBetter.app"
    spctl --assess --type execute --verbose=4 "$stage/mount/MacBetter.app"
fi
[[ "$(lipo -archs "$stage/mount/MacBetter.app/Contents/MacOS/MacBetter")" == "$(lipo -archs "$app/Contents/MacOS/MacBetter")" ]]
hdiutil detach -quiet "$stage/mount"
mounted=0

ditto -c -k --keepParent "$app" "$stage/$name.zip"
(
    cd "$stage"
    for extension in dmg zip; do
        shasum -a 256 "$name.$extension" > "$name.$extension.sha256"
        shasum -a 256 -c "$name.$extension.sha256"
    done
)
"$python" - "$stage" "${outputs[@]}" <<'PY'
import os
import sys
from pathlib import Path

stage = Path(sys.argv[1])
published = []
try:
    for name in sys.argv[2:]:
        os.link(stage / name, name, follow_symlinks=False)
        published.append(name)
except OSError:
    for name in published:
        if (stage / name).samefile(name):
            os.unlink(name)
    raise
PY

completed=1
