#!/usr/bin/env bash
set -euo pipefail

# Notarize, staple, and Gatekeeper-verify the macOS Desktop .dmg after Tauri
# builds it. Tauri notarizes the inner .app bundle, but the outer signed .dmg
# needs its own notarization ticket stapled so Gatekeeper accepts downloaded
# images when opened from a browser.

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo '::error::Usage: notarize-macos-dmg.sh <dmg-bundle-dir>' >&2
  exit 1
fi

dmg_dir="$1"

for var in APPLE_API_KEY_PATH APPLE_API_KEY APPLE_API_ISSUER; do
  if [ -z "${!var:-}" ]; then
    echo "::error::${var} is required to notarize the macOS DMG." >&2
    exit 1
  fi
done
: "${APPLE_API_KEY_PATH:=}" "${APPLE_API_KEY:=}" "${APPLE_API_ISSUER:=}"

if [ ! -f "$APPLE_API_KEY_PATH" ]; then
  echo "::error::Notarization key file not found: $APPLE_API_KEY_PATH" >&2
  exit 1
fi

if [ ! -d "$dmg_dir" ]; then
  echo "::error::DMG bundle directory not found: $dmg_dir" >&2
  exit 1
fi

dmgs=()
while IFS= read -r -d '' file; do
  dmgs+=("$file")
done < <(find "$dmg_dir" -maxdepth 1 -type f -name '*.dmg' -print0)

if [ "${#dmgs[@]}" -ne 1 ]; then
  echo "::error::Expected exactly 1 DMG in $dmg_dir, found ${#dmgs[@]}." >&2
  exit 1
fi

dmg="${dmgs[0]}"
notary_json="$(mktemp)"
trap 'rm -f "$notary_json"' EXIT

notary_exit=0
xcrun notarytool submit "$dmg" \
  --key "$APPLE_API_KEY_PATH" \
  --key-id "$APPLE_API_KEY" \
  --issuer "$APPLE_API_ISSUER" \
  --wait --timeout 20m \
  --output-format json > "$notary_json" || notary_exit=$?

notary_status=""
submission_id=""
# One field per line: notary statuses may contain spaces ("In Progress").
{ read -r notary_status; read -r submission_id; } < <(
  node -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write((data.status ?? "") + "\n" + (data.id ?? "") + "\n");
    } catch {
      process.stdout.write("\n\n");
    }
  ' "$notary_json"
) || true

if [ "$notary_exit" -ne 0 ] || [ "$notary_status" != 'Accepted' ] || [ -z "$submission_id" ]; then
  echo "::error::Apple notarization failed for $(basename "$dmg") (exit=${notary_exit}, status=${notary_status:-unknown}, id=${submission_id:-none})." >&2
  cat "$notary_json" >&2 || true
  if [ -n "${submission_id:-}" ]; then
    xcrun notarytool log "$submission_id" \
      --key "$APPLE_API_KEY_PATH" \
      --key-id "$APPLE_API_KEY" \
      --issuer "$APPLE_API_ISSUER" >&2 || true
  fi
  exit 1
fi

xcrun stapler staple "$dmg"
codesign --verify --strict --verbose=2 "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
