#!/usr/bin/env bash
set -euo pipefail

REPO="${SOFTDIVE_UPDATE_REPO:-rnjsrntkd95/softdive}"
ASSET_NAME="Softdive-macos-universal.zip"

if [ -n "${SOFTDIVE_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="${SOFTDIVE_INSTALL_DIR}"
  mkdir -p "${INSTALL_DIR}"
elif [ -w "/Applications" ]; then
  INSTALL_DIR="/Applications"
else
  INSTALL_DIR="${HOME}/Applications"
  mkdir -p "${INSTALL_DIR}"
  echo "Note: /Applications is not writable; installing to '${INSTALL_DIR}' instead."
fi

if [ ! -w "${INSTALL_DIR}" ]; then
  echo "Error: '${INSTALL_DIR}' is not writable. Please check permissions or set SOFTDIVE_INSTALL_DIR." >&2
  exit 1
fi

DEST_APP="${INSTALL_DIR}/Softdive.app"

if ! command -v bun >/dev/null 2>&1; then
  echo "Note: bun is not installed. Please install Bun before launching Softdive (https://bun.sh)." >&2
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

echo "[1/4] Fetching latest release from ${REPO}..."
API_URL="https://api.github.com/repos/${REPO}/releases/latest"
HTTP_CODE="$(curl -sS -o "${TMP_DIR}/release.json" -w "%{http_code}" \
  -H "Accept: application/vnd.github+json" \
  -H "User-Agent: Softdive-Installer" \
  "${API_URL}")"

if [ "${HTTP_CODE}" = "404" ]; then
  echo "No published release found yet for ${REPO}." >&2
  echo "Install from source instead:" >&2
  echo "  git clone https://github.com/${REPO}.git && cd softdive && bun install && bun run install:mac" >&2
  exit 1
fi

if [ "${HTTP_CODE}" != "200" ]; then
  echo "Error: GitHub API returned HTTP ${HTTP_CODE}." >&2
  exit 1
fi

TAG_NAME="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("tag_name",""))' "${TMP_DIR}/release.json")"
ZIP_URL="$(python3 -c 'import json,sys
data=json.load(open(sys.argv[1]))
target=sys.argv[2].lower()
for a in data.get("assets",[]):
    if a.get("name","").lower()==target:
        print(a.get("browser_download_url",""))
        break
' "${TMP_DIR}/release.json" "${ASSET_NAME}")"
SHA_URL="$(python3 -c 'import json,sys
data=json.load(open(sys.argv[1]))
target=(sys.argv[2]+".sha256").lower()
for a in data.get("assets",[]):
    if a.get("name","").lower()==target:
        print(a.get("browser_download_url",""))
        break
' "${TMP_DIR}/release.json" "${ASSET_NAME}")"

if [ -z "${ZIP_URL}" ]; then
  echo "Error: Could not find ${ASSET_NAME} in release ${TAG_NAME}." >&2
  exit 1
fi

echo "[2/4] Downloading Softdive ${TAG_NAME}..."
curl -fL --progress-bar -o "${TMP_DIR}/${ASSET_NAME}" "${ZIP_URL}"

if [ -n "${SHA_URL}" ]; then
  curl -fsSL -o "${TMP_DIR}/${ASSET_NAME}.sha256" "${SHA_URL}"
  EXPECTED="$(awk '{print tolower($1)}' "${TMP_DIR}/${ASSET_NAME}.sha256")"
  ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ASSET_NAME}" | awk '{print tolower($1)}')"
  if [ "${EXPECTED}" != "${ACTUAL}" ]; then
    echo "Error: SHA-256 checksum mismatch." >&2
    exit 1
  fi
fi

echo "[3/4] Extracting and signing locally (preserves macOS permissions across updates)..."
mkdir -p "${TMP_DIR}/extracted"
ditto -x -k "${TMP_DIR}/${ASSET_NAME}" "${TMP_DIR}/extracted"
NEW_APP="${TMP_DIR}/extracted/Softdive.app"
if [ ! -d "${NEW_APP}" ]; then
  echo "Error: Softdive.app not found inside ${ASSET_NAME}." >&2
  exit 1
fi

xattr -cr "${NEW_APP}"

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
if [ "${SIGN_IDENTITY}" = "-" ] && [ -x "${NEW_APP}/Contents/Resources/setup-local-cert.sh" ]; then
  bash "${NEW_APP}/Contents/Resources/setup-local-cert.sh"
  SIGN_IDENTITY="$(resolve_sign_identity)"
fi

if [ "${SIGN_IDENTITY}" != "-" ]; then
  codesign --force --deep --sign "${SIGN_IDENTITY}" "${NEW_APP}"
  codesign --verify --deep --strict "${NEW_APP}"
fi

echo "[4/4] Installing to ${DEST_APP}..."
BACKUP_APP="${DEST_APP}.backup-$$"
if [ -e "${DEST_APP}" ] || [ -L "${DEST_APP}" ]; then
  rm -rf "${BACKUP_APP}"
  mv "${DEST_APP}" "${BACKUP_APP}"
fi
if ditto "${NEW_APP}" "${DEST_APP}"; then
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
echo "Installed Softdive ${TAG_NAME} to ${DEST_APP}"
echo "Launch: open ${DEST_APP}"
echo "Future updates can be installed directly from the menu bar or Settings -> General."
