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

# Single source of truth for version: SOFTDIVE_VERSION or ../package.json
if [ -n "${SOFTDIVE_VERSION:-}" ]; then
  APP_VERSION="${SOFTDIVE_VERSION#v}"
else
  APP_VERSION="$(sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' ../package.json | head -n 1 || true)"
  if [ -z "${APP_VERSION}" ]; then
    APP_VERSION="0.4.0"
  fi
fi

# Numeric CFBundleVersion derived from semver (e.g. 0.4.0 -> 400, 1.2.3 -> 10203)
VER_CORE="${APP_VERSION%%-*}"
IFS='.' read -r V_MAJ V_MIN V_PAT <<< "${VER_CORE}"
V_MAJ="${V_MAJ:-0}"
V_MIN="${V_MIN:-0}"
V_PAT="${V_PAT:-0}"
if [[ "${V_MAJ}" =~ ^[0-9]+$ ]] && [[ "${V_MIN}" =~ ^[0-9]+$ ]] && [[ "${V_PAT}" =~ ^[0-9]+$ ]]; then
  BUILD_NUM=$((V_MAJ * 10000 + V_MIN * 100 + V_PAT))
else
  BUILD_NUM="1"
fi

echo "[1/5] Compiling Swift menu bar app (v${APP_VERSION})..."
MODULE_CACHE="/tmp/softdive-swift-module-cache"
mkdir -p "${MODULE_CACHE}"
ARCH="$(uname -m)"
SDK_VERSION="$(xcrun --show-sdk-version 2>/dev/null || echo "")"
SDK_MAJOR="${SDK_VERSION%%.*}"

SWIFT_SOURCES=(
  src/Protocol.swift
  src/KeychainStore.swift
  src/OverlayHUD.swift
  src/AXSensor.swift
  src/ScreenSensor.swift
  src/KillSwitch.swift
  src/AppOpener.swift
  src/InputDriver.swift
  src/AudioEngine.swift
  src/WakeWordEngine.swift
  src/CoreLauncher.swift
  src/UpdateManager.swift
  src/CoreBridge.swift
  src/VoiceBridge.swift
  src/PresencePanel.swift
  src/SettingsWindow.swift
  src/main.swift
)

SWIFT_FRAMEWORKS=(
  -framework AppKit
  -framework ApplicationServices
  -framework AVFoundation
  -framework CoreAudio
  -framework CoreGraphics
  -framework Foundation
  -framework ImageIO
  -framework Security
  -framework WebKit
)

if [ "${SOFTDIVE_UNIVERSAL:-0}" = "1" ]; then
  echo "    (universal binary build: arm64 + x86_64)"
  swiftc -O -module-cache-path "${MODULE_CACHE}" -target arm64-apple-macosx14.0 \
    -import-objc-header src/SherpaOnnxBridge.h \
    "${SWIFT_FRAMEWORKS[@]}" "${SWIFT_SOURCES[@]}" -o "${BUILD_DIR}/${APP_NAME}-arm64"
  swiftc -O -module-cache-path "${MODULE_CACHE}" -target x86_64-apple-macosx14.0 \
    -import-objc-header src/SherpaOnnxBridge.h \
    "${SWIFT_FRAMEWORKS[@]}" "${SWIFT_SOURCES[@]}" -o "${BUILD_DIR}/${APP_NAME}-x86_64"
  lipo -create -output "${MACOS_DIR}/${APP_NAME}" \
    "${BUILD_DIR}/${APP_NAME}-arm64" "${BUILD_DIR}/${APP_NAME}-x86_64"
  rm -f "${BUILD_DIR}/${APP_NAME}-arm64" "${BUILD_DIR}/${APP_NAME}-x86_64"
else
  SWIFT_FLAGS=(-O -module-cache-path "${MODULE_CACHE}" -import-objc-header src/SherpaOnnxBridge.h)
  if [[ "${SDK_MAJOR}" =~ ^[0-9]+$ ]] && [ "${SDK_MAJOR}" -ge 15 ]; then
    SWIFT_FLAGS+=(-target "${ARCH}-apple-macosx14.0")
    echo "    (macOS ${SDK_VERSION} SDK detected -> using -target ${ARCH}-apple-macosx14.0)"
  fi
  swiftc "${SWIFT_FLAGS[@]}" "${SWIFT_FRAMEWORKS[@]}" "${SWIFT_SOURCES[@]}" -o "${MACOS_DIR}/${APP_NAME}"
fi

echo "[2/5] Copying Info.plist and resources..."
cp Info.plist "${APP_BUNDLE}/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString ${APP_VERSION}" "${APP_BUNDLE}/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${BUILD_NUM}" "${APP_BUNDLE}/Contents/Info.plist"
if [ -f "Assets/AppIcon.icns" ]; then
  cp "Assets/AppIcon.icns" "${RESOURCES_DIR}/AppIcon.icns"
fi
if [ -d "ui" ]; then
  cp -R "ui" "${RESOURCES_DIR}/ui"
fi
if [ -f "setup-local-cert.sh" ]; then
  cp "setup-local-cert.sh" "${RESOURCES_DIR}/setup-local-cert.sh"
  chmod +x "${RESOURCES_DIR}/setup-local-cert.sh"
fi

echo "[3/5] Bundling Core runtime into app bundle..."
if command -v bun >/dev/null 2>&1; then
  mkdir -p "${RESOURCES_DIR}/core"
  bun build ../core/src/index.ts --target=bun --outfile="${RESOURCES_DIR}/core/index.js"
  bun build ../core/src/mcp-bridge.ts --target=bun --outfile="${RESOURCES_DIR}/core/mcp-bridge.js"
else
  echo "    (warning: bun not found; skipping Core bundle)" >&2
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
  echo "[4/5] Ad-hoc signing app bundle (set SOFTDIVE_SIGN_IDENTITY or run 'bun run setup:cert' to keep permissions across rebuilds)..."
  codesign --force --deep --sign - "${APP_BUNDLE}"
else
  echo "[4/5] Signing app bundle with '${SIGN_IDENTITY}'..."
  codesign --force --deep --sign "${SIGN_IDENTITY}" "${APP_BUNDLE}"
fi
codesign --verify --deep --strict "${APP_BUNDLE}"

echo "[5/5] Done: $(pwd)/${APP_BUNDLE} (v${APP_VERSION})"
