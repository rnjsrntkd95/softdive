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

echo "[1/3] Compiling Swift menu bar app..."
MODULE_CACHE="/tmp/softdive-swift-module-cache"
mkdir -p "${MODULE_CACHE}"
swiftc -O \
  -module-cache-path "${MODULE_CACHE}" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework AVFoundation \
  -framework CoreAudio \
  -framework CoreGraphics \
  -framework Foundation \
  src/Protocol.swift \
  src/OverlayHUD.swift \
  src/AXSensor.swift \
  src/ScreenSensor.swift \
  src/KillSwitch.swift \
  src/InputDriver.swift \
  src/AudioEngine.swift \
  src/CoreBridge.swift \
  src/VoiceBridge.swift \
  src/CommandPanel.swift \
  src/main.swift \
  -o "${MACOS_DIR}/${APP_NAME}"

echo "[2/3] Copying Info.plist..."
cp Info.plist "${APP_BUNDLE}/Contents/Info.plist"

echo "[3/3] Ad-hoc signing app bundle..."
codesign --force --deep --sign - "${APP_BUNDLE}"

echo "Built: $(pwd)/${APP_BUNDLE}"
