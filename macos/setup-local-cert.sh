#!/usr/bin/env bash
set -euo pipefail

CERT_NAME="${SOFTDIVE_SIGN_IDENTITY:-Softdive Local Dev}"
KEYCHAIN="${HOME}/Library/Keychains/login.keychain-db"

if security find-identity -v -p codesigning 2>/dev/null | grep -Fq "\"${CERT_NAME}\""; then
  echo "이미 '${CERT_NAME}' 로컬 서명 인증서가 키체인에 있습니다."
  exit 0
fi

if [ ! -f "${KEYCHAIN}" ]; then
  echo "오류: macOS 로그인 키체인을 찾을 수 없습니다 (${KEYCHAIN})." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

cat > "${TMP_DIR}/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_req
prompt = no

[dn]
CN = ${CERT_NAME}

[v3_req]
basicConstraints = CA:FALSE
keyUsage = digitalSignature
extendedKeyUsage = codeSigning
EOF

if [ -x "/usr/bin/openssl" ]; then
  OPENSSL_BIN="/usr/bin/openssl"
else
  OPENSSL_BIN="openssl"
fi

PKCS12_FLAGS=()
if "${OPENSSL_BIN}" version 2>/dev/null | grep -q "^OpenSSL 3"; then
  PKCS12_FLAGS+=(-legacy)
fi

"${OPENSSL_BIN}" req -x509 -newkey rsa:2048 -nodes \
  -keyout "${TMP_DIR}/cert.key" \
  -out "${TMP_DIR}/cert.pem" \
  -days 3650 \
  -config "${TMP_DIR}/cert.cnf" >/dev/null 2>&1

P12_PASS="$("${OPENSSL_BIN}" rand -hex 16)"
"${OPENSSL_BIN}" pkcs12 -export "${PKCS12_FLAGS[@]}" \
  -inkey "${TMP_DIR}/cert.key" \
  -in "${TMP_DIR}/cert.pem" \
  -out "${TMP_DIR}/cert.p12" \
  -passout "pass:${P12_PASS}" >/dev/null 2>&1

security import "${TMP_DIR}/cert.p12" -k "${KEYCHAIN}" -P "${P12_PASS}" -T /usr/bin/codesign
security add-trusted-cert -r trustRoot -p codeSign -k "${KEYCHAIN}" "${TMP_DIR}/cert.pem"

echo "로컬 서명 인증서 '${CERT_NAME}' 생성 및 키체인 등록 완료."
echo "임시 키 파일은 자동 삭제되었습니다. 이제 'bun run build:mac' 실행 시 자동으로 이 인증서로 서명됩니다."
