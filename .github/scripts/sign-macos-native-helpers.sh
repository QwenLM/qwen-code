#!/usr/bin/env bash
# shellcheck disable=SC2154 # MAC_CSC_LINK/MAC_CSC_KEY_PASSWORD/APPLE_TEAM_ID/APPLE_NOTARY_ISSUER_ID/APPLE_NOTARY_KEY_ID/APPLE_NOTARY_API_KEY_P8_BASE64 come from the release.yml env and are validated by the required-var loop below; shellcheck cannot see through `${!var:-}` indirect expansion.
set -euo pipefail

# Signs and notarizes the shipped macOS native helper binaries (ripgrep and
# qwen-session-scan) for release.yml (#19692). Runs on macOS and writes the
# verified binaries plus SHA256SUMS into OUT_DIR.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="${SCRIPT_DIR}/../../scripts/macos-native-helpers.mjs"
VENDOR_DIR="${VENDOR_DIR:-packages/core/vendor}"
OUT_DIR="${OUT_DIR:-${RUNNER_TEMP:?}/macos-native-helpers}"

work_dir="$(mktemp -d "${RUNNER_TEMP:?}/macos-helper-sign.XXXXXX")"
keychain="${work_dir}/qwen-native-helpers.keychain-db"

cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf -- "$work_dir"
}
trap cleanup EXIT

for var in MAC_CSC_LINK MAC_CSC_KEY_PASSWORD APPLE_TEAM_ID APPLE_NOTARY_ISSUER_ID APPLE_NOTARY_KEY_ID APPLE_NOTARY_API_KEY_P8_BASE64; do
  if [ -z "${!var:-}" ]; then
    echo "::error::${var} is required to sign and notarize macOS native helper binaries."
    exit 1
  fi
done

keychain_password="$(openssl rand -hex 32)"
certificate="${work_dir}/signing-cert.p12"
key_path="${work_dir}/AuthKey_${APPLE_NOTARY_KEY_ID}.p8"
printf '%s' "${MAC_CSC_LINK#*base64,}" | base64 --decode > "$certificate"
printf '%s' "$APPLE_NOTARY_API_KEY_P8_BASE64" | base64 --decode > "$key_path"

security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$certificate" -P "$MAC_CSC_KEY_PASSWORD" -A -t cert -f pkcs12 -k "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" login.keychain-db
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null

identity="$(security find-identity -v -p codesigning "$keychain" | sed -n 's/.*"\(Developer ID Application:.*\)"/\1/p' | head -n 1)"
if [ -z "$identity" ]; then
  echo '::error::Developer ID Application identity was not found in MAC_CSC_LINK.'
  exit 1
fi

rm -rf -- "$OUT_DIR"
mkdir -p "$OUT_DIR"

signed_count=0
while IFS= read -r rel_path; do
  [ -n "$rel_path" ] || continue
  dest="${OUT_DIR}/${rel_path}"
  mkdir -p "$(dirname "$dest")"
  cp "${VENDOR_DIR}/${rel_path}" "$dest"
  chmod 0755 "$dest"
  codesign --force --sign "$identity" --options runtime --timestamp "$dest"
  codesign --verify --strict --verbose=2 "$dest"
  signature="$(codesign -dv --verbose=4 "$dest" 2>&1)"
  if ! grep -q '^Authority=Developer ID Application:' <<<"$signature" \
    || ! grep -q '^CodeDirectory .*flags=.*runtime' <<<"$signature" \
    || ! grep -qxF "TeamIdentifier=${APPLE_TEAM_ID}" <<<"$signature"; then
    echo "::error::${rel_path} failed Developer ID / Hardened Runtime / TeamIdentifier verification."
    exit 1
  fi
  signed_count=$((signed_count + 1))
done < <(node "$HELPER" list --vendor-dir "$VENDOR_DIR")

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
  --key-id "$APPLE_NOTARY_KEY_ID" \
  --issuer "$APPLE_NOTARY_ISSUER_ID" \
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
      --key-id "$APPLE_NOTARY_KEY_ID" \
      --issuer "$APPLE_NOTARY_ISSUER_ID" >&2 || true
  fi
  exit 1
fi

node "$HELPER" write-sums --signed-dir "$OUT_DIR"
