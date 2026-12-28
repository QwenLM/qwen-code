#!/usr/bin/env bash
set -euo pipefail

hash_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -c1-32
  else
    shasum -a 256 | cut -c1-32
  fi
}

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

before_specs="screenshots.spec.ts workflow-page.spec.ts git-branch-picker.spec.ts session-workflow.spec.ts collaboration.spec.ts ask-user-details.spec.ts"
if [ "${WEB_SHELL_VISUALS_BASE_INCLUDE_SESSION_LIST:-0}" = '1' ]; then
  before_specs="${before_specs} mobile-session-list.spec.ts"
fi
before_specs="${before_specs} exec-tool-code-view.spec.ts"
before_specs="${before_specs} transcript-too-large.spec.ts"

key_hash="$({
  printf 'v1|%s|%s|%s|%s|%s|%s|%s\n' \
    "${RUNNER_ENV:-}" "${RUNNER_ARCH:-}" "${PLAYWRIGHT_BROWSERS_PATH:+baked}" \
    "${WEB_SHELL_VISUALS_BASE_INCLUDE_SESSION_LIST:-0}" \
    "${WEB_SHELL_VISUALS_BASE_TOUCH_ACTIONS:-0}" \
    "${WEB_SHELL_VISUALS_BASE_CURRENT_LAYOUT:-unknown}" \
    "${before_specs}"
  # Both lockfiles: the base install uses pnpm when pnpm-lock.yaml exists and
  # `npm ci` for the older bases that predate it, so hashing only pnpm-lock.yaml
  # would let two different npm resolutions share one key. `patches/` is hashed
  # for the same reason: postinstall runs patch-package even with prepare
  # skipped, and the @pierre/trees patch changes what the file browser renders.
  for p in \
    packages/web-shell \
    packages/sdk-typescript \
    packages/channels/github \
    packages/channels/base \
    packages/acp-bridge \
    packages/acp-protocol \
    packages/sdk-protocol \
    packages/core \
    patches \
    package.json \
    pnpm-workspace.yaml \
    tsconfig.json \
    pnpm-lock.yaml \
    package-lock.json; do
    printf '%s=%s\n' "${p}" "$(git -C base rev-parse --verify -q "HEAD:${p}" || echo missing)"
  done
  git -C base status --porcelain=v1 -uall -- packages/web-shell/client/e2e \
    | LC_ALL=C sort \
    | while IFS= read -r line; do
      [ -n "${line}" ] || continue
      rel="${line:3}"
      printf 'staged:%s\n' "${line}"
      if [ -f "base/${rel}" ]; then
        hash_file "base/${rel}"
      fi
    done
} | hash_stdin)"

printf 'key=web-shell-visuals-before-v1-%s\n' "${key_hash}"
