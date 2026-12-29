#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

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
DEST_APP="/Applications/Softdive.app"

echo "[3/3] ${DEST_APP} 설치..."
if [ ! -w "/Applications" ]; then
  echo "오류: /Applications 디렉터리에 쓸 수 없습니다. 권한을 확인한 뒤 다시 실행하거나 '${SRC_APP}'를 직접 실행해 주세요." >&2
  exit 1
fi

rm -rf "${DEST_APP}"
ditto "${SRC_APP}" "${DEST_APP}"

echo ""
echo "설치 완료: ${DEST_APP}"
echo "실행: open ${DEST_APP}"
echo "첫 실행 시 손쉬운 사용 · 화면 기록 · 마이크 권한을 허용해 주세요."
echo "이후 업데이트는 'git pull && bun run install:mac'으로 권한 초기화 없이 반영됩니다."
