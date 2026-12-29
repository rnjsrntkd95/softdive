#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

APP_NAME="Softdive"
BUILD_DIR="build"
APP_BUNDLE="${BUILD_DIR}/${APP_NAME}.app"
MACOS_DIR="${APP_BUNDLE}/Contents/MacOS"
RESOURCES_DIR="${APP_BUNDLE}/Contents/Resources"

rm -rf "${BUILD_DIR}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

echo "[1/4] Compiling Swift menu bar app..."
MODULE_CACHE="/tmp/softdive-swift-module-cache"
mkdir -p "${MODULE_CACHE}"
ARCH="$(uname -m)"
SDK_VERSION="$(xcrun --show-sdk-version 2>/dev/null || echo "")"
SDK_MAJOR="${SDK_VERSION%%.*}"
SWIFT_FLAGS=(-O -module-cache-path "${MODULE_CACHE}")
if [[ "${SDK_MAJOR}" =~ ^[0-9]+$ ]] && [ "${SDK_MAJOR}" -ge 15 ]; then
  SWIFT_FLAGS+=(-target "${ARCH}-apple-macosx14.0")
  echo "    (macOS ${SDK_VERSION} SDK detected -> using -target ${ARCH}-apple-macosx14.0)"
fi
swiftc "${SWIFT_FLAGS[@]}" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework AVFoundation \
  -framework CoreAudio \
  -framework CoreGraphics \
  -framework Foundation \
  -framework ImageIO \
  -framework Security \
  -framework WebKit \
  src/Protocol.swift \
  src/KeychainStore.swift \
  src/OverlayHUD.swift \
  src/AXSensor.swift \
  src/ScreenSensor.swift \
  src/KillSwitch.swift \
  src/InputDriver.swift \
  src/AudioEngine.swift \
  src/CoreLauncher.swift \
  src/CoreBridge.swift \
  src/VoiceBridge.swift \
  src/PresencePanel.swift \
  src/SettingsWindow.swift \
  src/main.swift \
  -o "${MACOS_DIR}/${APP_NAME}"

echo "[2/4] Copying Info.plist and resources..."
cp Info.plist "${APP_BUNDLE}/Contents/Info.plist"
if [ -f "Assets/AppIcon.icns" ]; then
  cp "Assets/AppIcon.icns" "${RESOURCES_DIR}/AppIcon.icns"
fi
if [ -d "ui" ]; then
  cp -R "ui" "${RESOURCES_DIR}/ui"
fi

resolve_sign_identity() {
  if [ -n "${SOFTDIVE_SIGN_IDENTITY:-}" ]; then
    echo "${SOFTDIVE_SIGN_IDENTITY}"
    return
  fi
  local identities
  identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  local match
  match="$(echo "${identities}" | sed -nE 's/.*"((Developer ID Application|Apple Development):[^"]+)".*/\1/p' | head -n 1 || true)"
  if [ -n "${match}" ]; then
    echo "${match}"
    return
  fi
  if echo "${identities}" | grep -Fq '"Softdive Local Dev"'; then
    echo "Softdive Local Dev"
    return
  fi
  echo "-"
}

SIGN_IDENTITY="$(resolve_sign_identity)"
if [ "${SIGN_IDENTITY}" = "-" ]; then
  echo "[3/4] Ad-hoc signing app bundle (set SOFTDIVE_SIGN_IDENTITY or run 'bun run setup:cert' to keep permissions across rebuilds)..."
  codesign --force --deep --sign - "${APP_BUNDLE}"
else
  echo "[3/4] Signing app bundle with '${SIGN_IDENTITY}'..."
  codesign --force --deep --sign "${SIGN_IDENTITY}" "${APP_BUNDLE}"
fi
codesign --verify --deep --strict "${APP_BUNDLE}"

echo "[4/4] Done: $(pwd)/${APP_BUNDLE}"
