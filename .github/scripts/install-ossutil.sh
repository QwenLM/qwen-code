#!/usr/bin/env bash
set -euo pipefail

machine=$(uname -m)
case "$machine" in
  x86_64 | amd64)
    arch=amd64
    sha256=dcc512e4a893e16bbee63bc769339d8e56b21744fd83c8212a9d8baf28767343
    ;;
  aarch64 | arm64)
    arch=arm64
    sha256=f612c2a88d4d28363e254168d521fac5df632f2547ba84eaebacf6497dc04d57
    ;;
  *)
    echo "::error::Unsupported ossutil architecture: $machine" >&2
    exit 1
    ;;
esac

version=1.7.19
url=${OSSUTIL_URL:-https://gosspublic.alicdn.com/ossutil/${version}/ossutil-v${version}-linux-${arch}.zip}
sha256=${OSSUTIL_SHA256:-$sha256}
if [[ ! "$sha256" =~ ^[[:xdigit:]]{64}$ ]]; then
  echo '::error::OSSUTIL_SHA256 must be a single SHA-256 digest' >&2
  exit 1
fi
work=$(mktemp -d "${RUNNER_TEMP:?}/ossutil-install.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
curl -fsSL --connect-timeout 15 --max-time 300 -- "$url" > "$work/ossutil.zip"
printf '%s  %s\n' "$sha256" 'ossutil.zip' | (cd "$work" && sha256sum --strict --check)
unzip -q "$work/ossutil.zip" -d "$work"
binary=$(find "$work" -type f \( -name 'ossutil' -o -name 'ossutil64' \) -print -quit)
if [[ -z "$binary" ]]; then
  echo '::error::ossutil binary not found in downloaded archive' >&2
  exit 1
fi
mkdir -p "$RUNNER_TEMP/ossutil-bin"
install -m 0755 "$binary" "$RUNNER_TEMP/ossutil-bin/ossutil"
"$RUNNER_TEMP/ossutil-bin/ossutil" >/dev/null
printf '%s\n' "$RUNNER_TEMP/ossutil-bin" >> "${GITHUB_PATH:?}"
