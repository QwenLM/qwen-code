#!/usr/bin/env bash
# shellcheck disable=SC2154 # MAC_CSC_LINK/MAC_CSC_KEY_PASSWORD/APPLE_TEAM_ID/APPLE_NOTARY_ISSUER_ID/APPLE_NOTARY_KEY_ID/APPLE_NOTARY_API_KEY_P8_BASE64 come from the workflow env and are validated by the required-var loop below; shellcheck cannot see through `${!var:-}` indirect expansion.
set -euo pipefail

# Signs (and in release mode, Apple-notarizes) every Mach-O binary inside a
# packaged macOS arm64 Bun AOT preview archive, verifies every signature under
# Hardened Runtime, repacks the tarball, and refreshes SHA256SUMS (#21902).
#
# With --executable it signs one single-file executable in place instead. The
# native files inside it are data to codesign and keep their own signatures;
# disable-library-validation lets the executable load them once unpacked.
#
# Usage:
#   sign-bun-aot-macos.sh --archive PATH --out-dir DIR --mode <release|adhoc>
#   sign-bun-aot-macos.sh --executable PATH --mode <release|adhoc>

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENTITLEMENTS="${SCRIPT_DIR}/bun-aot-macos-entitlements.plist"

archive=""
executable=""
out_dir=""
mode=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --archive)
      [ "$#" -ge 2 ] || { echo '::error::--archive requires a value.' >&2; exit 1; }
      archive="$2"
      shift 2
      ;;
    --executable)
      [ "$#" -ge 2 ] || { echo '::error::--executable requires a value.' >&2; exit 1; }
      executable="$2"
      shift 2
      ;;
    --out-dir)
      [ "$#" -ge 2 ] || { echo '::error::--out-dir requires a value.' >&2; exit 1; }
      out_dir="$2"
      shift 2
      ;;
    --mode)
      [ "$#" -ge 2 ] || { echo '::error::--mode requires a value.' >&2; exit 1; }
      mode="$2"
      shift 2
      ;;
    *)
      echo "::error::Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ -n "$executable" ]; then
  if [ -n "$archive" ] || [ -n "$out_dir" ]; then
    echo '::error::--executable cannot be combined with --archive or --out-dir.' >&2
    exit 1
  fi
elif [ -z "$archive" ] || [ -z "$out_dir" ]; then
  echo '::error::Usage: sign-bun-aot-macos.sh (--archive PATH --out-dir DIR | --executable PATH) --mode <release|adhoc>' >&2
  exit 1
fi
if [ "$mode" != 'release' ] && [ "$mode" != 'adhoc' ]; then
  echo "::error::--mode must be 'release' or 'adhoc' (got '${mode:-<empty>}')." >&2
  exit 1
fi
if [ ! -f "${executable:-$archive}" ]; then
  echo "::error::File not found: ${executable:-$archive}" >&2
  exit 1
fi
if [ ! -f "$ENTITLEMENTS" ]; then
  echo "::error::Entitlements plist not found: $ENTITLEMENTS" >&2
  exit 1
fi

work_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/bun-aot-macos-sign.XXXXXX")"
keychain="${work_dir}/bun-aot-macos.keychain-db"

cleanup() {
  if [ "$mode" = 'release' ]; then
    security delete-keychain "$keychain" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$work_dir"
}
trap cleanup EXIT

identity='-'
key_path=""
if [ "$mode" = 'release' ]; then
  for var in MAC_CSC_LINK MAC_CSC_KEY_PASSWORD APPLE_TEAM_ID APPLE_NOTARY_ISSUER_ID APPLE_NOTARY_KEY_ID APPLE_NOTARY_API_KEY_P8_BASE64; do
    if [ -z "${!var:-}" ]; then
      echo "::error::${var} is required to sign and notarize the macOS Bun AOT build." >&2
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
    echo '::error::Developer ID Application identity was not found in MAC_CSC_LINK.' >&2
    exit 1
  fi
  echo "::add-mask::$identity"
fi

# sign_macho PATH NAME IS_JIT_RUNTIME
sign_macho() {
  local bin_path="$1" name="$2" is_jit_runtime="$3"
  local signature ent_xml
  local sign_args=(--force --sign "$identity" --options runtime)
  if [ "$mode" = 'release' ]; then
    sign_args+=(--timestamp)
  fi
  if [ "$is_jit_runtime" -eq 1 ]; then
    sign_args+=(--entitlements "$ENTITLEMENTS")
  fi

  codesign "${sign_args[@]}" "$bin_path"
  codesign --verify --strict --verbose=2 "$bin_path"
  signature="$(codesign -dv --verbose=4 "$bin_path" 2>&1)"

  if ! grep -q '^CodeDirectory .*flags=.*runtime' <<<"$signature"; then
    echo "::error::${name} is missing Hardened Runtime flag after signing." >&2
    exit 1
  fi
  if [ "$mode" = 'release' ]; then
    if ! grep -q '^Authority=Developer ID Application:' <<<"$signature" \
      || ! grep -qxF "TeamIdentifier=${APPLE_TEAM_ID}" <<<"$signature"; then
      echo "::error::${name} failed Developer ID / TeamIdentifier verification." >&2
      exit 1
    fi
  fi
  if [ "$is_jit_runtime" -eq 1 ]; then
    ent_xml="$(codesign -d --entitlements - --xml "$bin_path" 2>/dev/null || true)"
    if ! grep -q 'com.apple.security.cs.allow-jit' <<<"$ent_xml" \
      || ! grep -q 'com.apple.security.cs.allow-unsigned-executable-memory' <<<"$ent_xml" \
      || ! grep -q 'com.apple.security.cs.disable-library-validation' <<<"$ent_xml"; then
      echo "::error::${name} is missing required Bun Hardened Runtime entitlements." >&2
      exit 1
    fi
  fi
}

# notarize PATH
notarize() {
  local zip_path="${work_dir}/notarize.zip"
  local notary_json="${work_dir}/notary-result.json"
  /usr/bin/ditto -c -k --keepParent "$1" "$zip_path"

  local notary_exit=0
  xcrun notarytool submit "$zip_path" \
    --key "$key_path" \
    --key-id "$APPLE_NOTARY_KEY_ID" \
    --issuer "$APPLE_NOTARY_ISSUER_ID" \
    --wait --timeout 20m \
    --output-format json > "$notary_json" || notary_exit=$?

  local notary_status="" submission_id=""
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
    echo "::error::Apple notarization failed for the macOS Bun AOT build (exit=${notary_exit}, status=${notary_status:-unknown}, id=${submission_id:-none})." >&2
    cat "$notary_json" >&2 || true
    if [ -n "${submission_id:-}" ]; then
      xcrun notarytool log "$submission_id" \
        --key "$key_path" \
        --key-id "$APPLE_NOTARY_KEY_ID" \
        --issuer "$APPLE_NOTARY_ISSUER_ID" >&2 || true
    fi
    exit 1
  fi
}

if [ -n "$executable" ]; then
  sign_macho "$executable" "$(basename "$executable")" 1
  if [ "$mode" = 'release' ]; then
    notarize "$executable"
  fi
  echo "Signed ${executable} (mode=${mode})."
  exit 0
fi

unpack_dir="${work_dir}/unpack"
mkdir -p "$unpack_dir"
tar -xzf "$archive" -C "$unpack_dir"
pkg_root="${unpack_dir}/qwen-code"

for required in lib/qwen-aot bun/bin/bun; do
  if [ ! -f "${pkg_root}/${required}" ]; then
    echo "::error::Expected Bun AOT binary missing from archive: ${required}" >&2
    exit 1
  fi
done

signed_count=0
signed_qwen_aot=0
signed_bun=0

while IFS= read -r -d '' bin_path; do
  file_type="$(file -b "$bin_path")"
  case "$file_type" in
    *Mach-O*) ;;
    *) continue ;;
  esac

  rel_path="${bin_path#"${pkg_root}/"}"
  is_jit_runtime=0
  case "$rel_path" in
    lib/qwen-aot)
      is_jit_runtime=1
      signed_qwen_aot=1
      ;;
    bun/bin/bun)
      is_jit_runtime=1
      signed_bun=1
      ;;
  esac
  sign_macho "$bin_path" "$rel_path" "$is_jit_runtime"
  signed_count=$((signed_count + 1))
done < <(find "$pkg_root" -type f -print0)

if [ "$signed_count" -eq 0 ] || [ "$signed_qwen_aot" -ne 1 ] || [ "$signed_bun" -ne 1 ]; then
  echo "::error::Incomplete Mach-O signing coverage (count=${signed_count}, qwen-aot=${signed_qwen_aot}, bun=${signed_bun})." >&2
  exit 1
fi

if [ "$mode" = 'release' ]; then
  notarize "$pkg_root"
fi

mkdir -p "$out_dir"
archive_name="$(basename "$archive")"
repacked="${work_dir}/${archive_name}"
COPYFILE_DISABLE=1 tar -czf "$repacked" -C "$unpack_dir" qwen-code
mv -f "$repacked" "${out_dir}/${archive_name}"

(
  cd "$out_dir"
  shasum -a 256 "$archive_name" > SHA256SUMS
  shasum -a 256 --check SHA256SUMS
)

echo "Signed ${signed_count} Mach-O binaries in ${archive_name} (mode=${mode})."
