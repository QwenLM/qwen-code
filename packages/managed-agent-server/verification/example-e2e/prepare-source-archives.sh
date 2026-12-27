#!/usr/bin/env bash
set -euo pipefail

output=$1
fixtures=$(CDPATH='' cd -- "$(dirname -- "$0")/fixtures" && pwd)
script_directory=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "${output}"
archive() {
  tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner \
    -C "${fixtures}/$1" -cf - . | gzip -n >"${output}/$2"
}
archive direct-skill direct-skill.tar.gz
archive suite example-suite.tar.gz
cp "${fixtures}/example-mcp-server.mjs" "${output}/example-mcp-server.mjs"
node "${script_directory}/source-artifacts.mjs" "${output}"
