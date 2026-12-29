#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [ -n "${SOFTDIVE_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="${SOFTDIVE_INSTALL_DIR}"
  mkdir -p "${INSTALL_DIR}"
elif [ -w "/Applications" ]; then
  INSTALL_DIR="/Applications"
else
  INSTALL_DIR="${HOME}/Applications"
  mkdir -p "${INSTALL_DIR}"
  echo "참고: /Applications에 쓰기 권한이 없어 '${INSTALL_DIR}'에 설치합니다."
fi

if [ ! -w "${INSTALL_DIR}" ]; then
  echo "오류: '${INSTALL_DIR}' 디렉터리에 쓸 수 없습니다. 권한을 확인하거나 SOFTDIVE_INSTALL_DIR을 지정해 주세요." >&2
  exit 1
fi

DEST_APP="${INSTALL_DIR}/Softdive.app"

if ! command -v bun >/dev/null 2>&1; then
  echo "참고: bun이 설치되어 있지 않습니다. 앱 실행 전 Bun을 설치해 주세요 (https://bun.sh)." >&2
fi

echo "[1/3] 로컬 코드 서명 인증서 확인 (업데이트 후에도 macOS 권한 유지)..."
chmod +x macos/setup-local-cert.sh
./macos/setup-local-cert.sh

echo "[2/3] Softdive macOS 앱 빌드..."
chmod +x macos/build.sh
./macos/build.sh

SRC_APP="macos/build/Softdive.app"

echo "[3/3] ${DEST_APP} 설치..."
BACKUP_APP="${DEST_APP}.backup-$$"
if [ -e "${DEST_APP}" ] || [ -L "${DEST_APP}" ]; then
  rm -rf "${BACKUP_APP}"
  mv "${DEST_APP}" "${BACKUP_APP}"
fi
if ditto "${SRC_APP}" "${DEST_APP}"; then
  rm -rf "${BACKUP_APP}"
  touch "${DEST_APP}"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "${DEST_APP}" >/dev/null 2>&1 || true
else
  if [ -e "${BACKUP_APP}" ] || [ -L "${BACKUP_APP}" ]; then
    rm -rf "${DEST_APP}"
    mv "${BACKUP_APP}" "${DEST_APP}"
  fi
  exit 1
fi

echo ""
echo "설치 완료: ${DEST_APP}"
echo "실행: open \"${DEST_APP}\""
echo "첫 실행 시 손쉬운 사용 · 화면 기록 · 마이크 권한을 허용해 주세요."
echo "이후 업데이트는 'git pull && bun run install:mac'으로 권한 초기화 없이 반영됩니다."
