#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_DIR="$(cd "${BRIDGE_DIR}/.." && pwd)"
APP_DIR="${BRIDGE_DIR}/build/PickyBridge.app"
SIGN_ID="${PICKY_CODESIGN_ID:-264DEC3352C37C3F3B4E15F7E709CDC37A536852}"
APP_VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "${REPO_DIR}/package.json")"
if [[ ! "${APP_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "error: invalid version '${APP_VERSION}' in ${REPO_DIR}/package.json" >&2
  exit 1
fi

if [ "${SIGN_ID}" = "-" ]; then
  echo "error: ad-hoc signing '-' is forbidden (causes repeated macOS Photos prompts)" >&2
  exit 1
fi

swift build --package-path "${BRIDGE_DIR}" -c release --arch arm64
BIN_PATH="$(swift build --package-path "${BRIDGE_DIR}" -c release --arch arm64 --show-bin-path)/PickyBridge"

rm -rf "${APP_DIR}"
mkdir -p "${APP_DIR}/Contents/MacOS"
cp "${BIN_PATH}" "${APP_DIR}/Contents/MacOS/PickyBridge"
chmod +x "${APP_DIR}/Contents/MacOS/PickyBridge"

cat > "${APP_DIR}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>PickyBridge</string>
  <key>CFBundleIdentifier</key>
  <string>ai.hexly.picky</string>
  <key>CFBundleName</key>
  <string>PickyBridge</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSPhotoLibraryUsageDescription</key>
  <string>PickyBridge reads your Apple Photos library for local preview streaming, metadata sync, and user-confirmed deletion to Recently Deleted.</string>
</dict>
</plist>
PLIST

ENTITLEMENTS="${BRIDGE_DIR}/build/PickyBridge.entitlements"
cat > "${ENTITLEMENTS}" <<'ENT'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.app-sandbox</key>
  <false/>
  <key>com.apple.security.personal-information.photos-library</key>
  <true/>
</dict>
</plist>
ENT

codesign --force --options runtime --entitlements "${ENTITLEMENTS}" --sign "${SIGN_ID}" "${APP_DIR}"
codesign --verify --deep --strict "${APP_DIR}"
echo "Signed and verified: ${APP_DIR}"
