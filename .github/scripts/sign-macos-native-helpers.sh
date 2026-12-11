#!/usr/bin/env bash
set -euo pipefail

# Signs and notarizes the shipped macOS native helper binaries (ripgrep and
# qwen-session-scan) for release.yml (#19692). Runs on a macOS runner and
# writes the verified binaries plus manifest.json into OUT_DIR.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKER="${SCRIPT_DIR}/../../scripts/macos-codesign-check.mjs"
VENDOR_DIR="${VENDOR_DIR:-packages/core/vendor}"
OUT_DIR="${OUT_DIR:-${RUNNER_TEMP:?}/macos-native-helpers}"

work_dir="$(mktemp -d "${RUNNER_TEMP:?}/macos-helper-sign.XXXXXX")"
keychain="${work_dir}/qwen-native-helpers.keychain-db"

cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf -- "$work_dir"
}
trap cleanup EXIT

if [ -n "${APPLE_CERTIFICATE:-}" ] && [ -n "${APPLE_CERTIFICATE_PASSWORD:-}" ]; then
  certificate_data="$APPLE_CERTIFICATE"
  certificate_password="$APPLE_CERTIFICATE_PASSWORD"
elif [ -n "${MAC_CSC_LINK:-}" ] && [ -n "${MAC_CSC_KEY_PASSWORD:-}" ]; then
  certificate_data="$MAC_CSC_LINK"
  certificate_password="$MAC_CSC_KEY_PASSWORD"
else
  echo '::error::A complete APPLE_CERTIFICATE pair or MAC_CSC pair is required to sign macOS native helper binaries.'
  exit 1
fi

if [ -n "${APPLE_API_ISSUER:-}" ] && [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_KEY_P8:-}" ]; then
  api_issuer="$APPLE_API_ISSUER"
  api_key="$APPLE_API_KEY"
  key_path="${work_dir}/AuthKey_${api_key}.p8"
  printf '%s' "$APPLE_API_KEY_P8" > "$key_path"
elif [ -n "${APPLE_NOTARY_ISSUER_ID:-}" ] && [ -n "${APPLE_NOTARY_KEY_ID:-}" ] && [ -n "${APPLE_NOTARY_API_KEY_P8_BASE64:-}" ]; then
  api_issuer="$APPLE_NOTARY_ISSUER_ID"
  api_key="$APPLE_NOTARY_KEY_ID"
  key_path="${work_dir}/AuthKey_${api_key}.p8"
  printf '%s' "$APPLE_NOTARY_API_KEY_P8_BASE64" | base64 --decode > "$key_path"
else
  echo '::error::A complete APPLE_API notarization set or APPLE_NOTARY set is required to notarize macOS native helper binaries.'
  exit 1
fi

keychain_password="${APPLE_KEYCHAIN_PASSWORD:-$(openssl rand -hex 32)}"
certificate="${work_dir}/signing-cert.p12"
certificate_data="${certificate_data#*base64,}"
printf '%s' "$certificate_data" | base64 --decode > "$certificate"

security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$certificate" -P "$certificate_password" -A -t cert -f pkcs12 -k "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" login.keychain-db
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null

identity="$(security find-identity -v -p codesigning "$keychain" | sed -n 's/.*"\(Developer ID Application:.*\)"/\1/p' | head -n 1)"
if [ -z "$identity" ]; then
  echo '::error::Developer ID Application identity was not found in the imported signing certificate.'
  exit 1
fi

rm -rf -- "$OUT_DIR"
mkdir -p "$OUT_DIR"

signed_count=0
while IFS= read -r rel_path; do
  [ -n "$rel_path" ] || continue
  src="${VENDOR_DIR}/${rel_path}"
  dest="${OUT_DIR}/${rel_path}"
  mkdir -p "$(dirname "$dest")"
  cp "$src" "$dest"
  chmod 0755 "$dest"
  codesign --force --sign "$identity" --options runtime --timestamp "$dest"
  codesign --verify --strict --verbose=2 "$dest"
  signature="$(codesign -dv --verbose=4 "$dest" 2>&1)"
  if ! grep -q '^Authority=Developer ID Application:' <<<"$signature"; then
    echo "::error::${rel_path} was not signed with a Developer ID Application authority."
    exit 1
  fi
  if ! grep -q '^CodeDirectory .*flags=.*runtime' <<<"$signature"; then
    echo "::error::${rel_path} is missing the Hardened Runtime flag."
    exit 1
  fi
  if ! grep -q '^TeamIdentifier=' <<<"$signature" || grep -qx 'TeamIdentifier=not set' <<<"$signature"; then
    echo "::error::${rel_path} is missing a TeamIdentifier."
    exit 1
  fi
  if [ -n "${APPLE_TEAM_ID:-}" ] && ! grep -qxF "TeamIdentifier=${APPLE_TEAM_ID}" <<<"$signature"; then
    echo "::error::${rel_path} TeamIdentifier does not match configured APPLE_TEAM_ID."
    exit 1
  fi
  node "$CHECKER" verify-file "$dest"
  signed_count=$((signed_count + 1))
done < <(node "$CHECKER" list --vendor-dir "$VENDOR_DIR")

if [ "$signed_count" -eq 0 ]; then
  echo '::error::No macOS native helper binaries were signed.'
  exit 1
fi

zip_path="${work_dir}/macos-native-helpers.zip"
notary_json="${work_dir}/notary-result.json"
/usr/bin/ditto -c -k --keepParent "$OUT_DIR" "$zip_path"

notary_exit=0
xcrun notarytool submit "$zip_path" \
  --key "$key_path" \
  --key-id "$api_key" \
  --issuer "$api_issuer" \
  --wait --timeout 20m \
  --output-format json > "$notary_json" || notary_exit=$?

notary_status=""
submission_id=""
read -r notary_status submission_id < <(
  node -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write((data.status ?? "") + " " + (data.id ?? "") + "\n");
    } catch {
      process.stdout.write("\n");
    }
  ' "$notary_json"
) || true

if [ "$notary_exit" -ne 0 ] || [ "$notary_status" != 'Accepted' ] || [ -z "$submission_id" ]; then
  echo "::error::Apple notarization failed for macOS native helper binaries (exit=${notary_exit}, status=${notary_status:-unknown}, id=${submission_id:-none})."
  cat "$notary_json" >&2 || true
  if [ -n "${submission_id:-}" ]; then
    xcrun notarytool log "$submission_id" \
      --key "$key_path" \
      --key-id "$api_key" \
      --issuer "$api_issuer" >&2 || true
  fi
  exit 1
fi

node "$CHECKER" write-manifest \
  --signed-dir "$OUT_DIR" \
  --submission-id "$submission_id" \
  --status "$notary_status"
