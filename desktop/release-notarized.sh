#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
architecture="${1:-}"
case "$architecture" in arm64|x86_64) ;; *) echo "Use arm64 or x86_64." >&2; exit 2 ;; esac
: "${DEVELOPER_ID_APPLICATION:?Set the exact Developer ID Application identity.}"
: "${NOTARYTOOL_PROFILE:?Set the notarization Keychain profile.}"
[[ "$DEVELOPER_ID_APPLICATION" == "Developer ID Application: "* ]]
security find-identity -v -p codesigning | grep -F -- "\"$DEVELOPER_ID_APPLICATION\"" >/dev/null
xcrun notarytool history --keychain-profile "$NOTARYTOOL_PROFILE" --output-format json >/dev/null
export DEVELOPER_ID_APPLICATION NOTARYTOOL_PROFILE
./build-app.sh release "$architecture"
./package-trial.sh "$architecture"
