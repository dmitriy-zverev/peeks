#!/usr/bin/env bash
# Sign Peeks with a stable local code-signing identity so macOS TCC
# (Screen Recording, etc.) keeps the granted permission across local rebuilds.
set -euo pipefail

APP="${1:-src-tauri/target/universal-apple-darwin/release/bundle/macos/Peeks.app}"
# Legacy file/identity names are kept intentionally so existing macOS TCC
# permissions and the local signing certificate survive the Peeks rename.
DIR="${HOME}/.tauri/snapcode-codesign"
KEYCHAIN="${DIR}/snapcode-signing.keychain-db"
IDENTITY="Snapcode Local Signing"
PASS_FILE="${DIR}/pass"

mkdir -p "$DIR"
if [ ! -f "$PASS_FILE" ]; then
  openssl rand -hex 16 > "$PASS_FILE"
  chmod 600 "$PASS_FILE"
fi
PASS="$(cat "$PASS_FILE")"

if [ ! -f "$DIR/cert.p12" ]; then
  cat > "$DIR/openssl.cnf" <<'CFG'
[req]
distinguished_name=dn
x509_extensions=codesign
prompt=no
[dn]
CN=Snapcode Local Signing
[codesign]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
CFG
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$DIR/key.pem" -out "$DIR/cert.pem" \
    -days 3650 -config "$DIR/openssl.cnf" >/dev/null 2>&1
  openssl pkcs12 -export -out "$DIR/cert.p12" \
    -inkey "$DIR/key.pem" -in "$DIR/cert.pem" \
    -passout "pass:${PASS}" -name "$IDENTITY" >/dev/null 2>&1
fi

if [ ! -f "$KEYCHAIN" ]; then
  security create-keychain -p "$PASS" "$KEYCHAIN"
fi
security unlock-keychain -p "$PASS" "$KEYCHAIN"
security set-keychain-settings -t 3600 -u "$KEYCHAIN"
if ! security find-certificate -c "$IDENTITY" "$KEYCHAIN" >/dev/null 2>&1; then
  security import "$DIR/cert.p12" -k "$KEYCHAIN" -P "$PASS" \
    -T /usr/bin/codesign -T /usr/bin/security -A >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: \
    -s -k "$PASS" "$KEYCHAIN" >/dev/null
fi

if [ "${1:-}" = "--setup" ]; then
  echo "$KEYCHAIN"
  exit 0
fi

codesign --force --deep --sign "$IDENTITY" --keychain "$KEYCHAIN" \
  --identifier com.dmitriy-zverev.snapcode "$APP"
codesign --verify --deep --strict "$APP"
echo "Signed $APP"
