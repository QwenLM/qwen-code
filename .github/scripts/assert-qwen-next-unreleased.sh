#!/usr/bin/env bash
# Fails unless neither the tag nor a GitHub release for it exists. A lookup that
# fails for any other reason than "not found" fails, too.
#
# Drafts are only listed for a token with `contents: write`, and creating a
# release does not fail when a draft of the same tag exists. The job that
# creates the release therefore runs this again.
#
# Usage: GH_TOKEN=... assert-qwen-next-unreleased.sh TAG
set -euo pipefail

tag="$1"
repo="${GITHUB_REPOSITORY:?}"

if output="$(gh api "repos/${repo}/git/ref/tags/${tag}" 2>&1)"; then
  echo "::error::Tag ${tag} already exists; use the next version." >&2
  exit 1
elif ! grep -q 'HTTP 404' <<<"$output"; then
  echo "::error::Could not look up tag ${tag}: ${output}" >&2
  exit 1
fi

releases="$(gh api --paginate "repos/${repo}/releases?per_page=100" --jq '.[].tag_name')"
if grep -qxF -- "$tag" <<<"$releases"; then
  echo "::error::A release or draft for ${tag} already exists; delete the draft or use the next version." >&2
  exit 1
fi
