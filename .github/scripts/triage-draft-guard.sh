#!/usr/bin/env bash
# shellcheck disable=SC2154 # NUMBER/VALIDATOR_DIR are injected by the 'Verify triage drafts' step env in qwen-triage.yml; GITHUB_REPOSITORY is runner-provided.
# Triage draft guard body, staged at the container root before the agent runs
# (see 'Stage triage validator') so it executes as trusted root-side code, not
# from the agent-writable workspace. Env-driven: RUNNER_TEMP, VALIDATOR_DIR,
# SANITIZE_DROPPED, TARGET_KIND, GITHUB_EVENT_NAME, GITHUB_REPOSITORY, NUMBER,
# GH_TOKEN. Design: docs/design/2026-12-02-triage-draft-guard.md.
set -euo pipefail
DRAFT_DIR="${RUNNER_TEMP:?}/triage-drafts"
DRAFTS="$DRAFT_DIR/actions.jsonl"
if [ "${SANITIZE_DROPPED:-}" = 'tainted' ]; then
  echo "::error title=Triage drafts dropped::Sanitize deleted the draft set as possibly tainted (agent processes survived SIGKILL); nothing will be published. This is not a path typo — check the 'Sanitize triage drafts' log for surviving processes."
  exit 1
fi
if [ -L "$DRAFTS" ] || [ ! -f "$DRAFTS" ] || ! grep -q '[^[:space:]]' "$DRAFTS"; then
  echo "::error title=Triage drafts missing::The triage agent succeeded but $DRAFTS is missing, empty, or not a regular file — nothing will be published. Causes that fit: drafts written outside QWEN_TRIAGE_DRAFT_DIR (compare the write_file paths in the 'Run Qwen Triage' log against $DRAFT_DIR), a documented no-op exit (the skill's Duplicate Guard skips an already-triaged target on unattended events), or Sanitize stripping a non-regular actions.jsonl. Read the agent's response summary to tell them apart."
  exit 1
fi
KIND="${TARGET_KIND:-issue}"
if [ "${GITHUB_EVENT_NAME:-}" = 'workflow_dispatch' ]; then
  # || KIND='' so a failing gh (403/transport) reaches the empty-check below
  # instead of aborting at the assignment under set -e.
  KIND="$(gh api "repos/${GITHUB_REPOSITORY}/issues/${NUMBER}" --jq 'if .pull_request then "pr" else "issue" end')" || KIND=''
  if [ -z "$KIND" ]; then
    echo "::error title=Triage target unresolved::Could not resolve the target kind for ${NUMBER}; nothing will be published."
    exit 1
  fi
fi
# Mirror the publisher's mkdir compensation (upload carries files, not empty
# dirs); a non-directory bodies still fails closed in validateDrafts.
mkdir -p "$DRAFT_DIR/bodies" 2>/dev/null || true
if ! node "$VALIDATOR_DIR/triage-publish.mjs" --validate-only --drafts "$DRAFT_DIR" --target-kind "$KIND"; then
  echo "::error title=Triage drafts invalid::The publisher's validator rejected the drafts (see the error above); nothing will be published. Compare the write_file paths in the 'Run Qwen Triage' log against $DRAFT_DIR."
  exit 1
fi
echo "Triage drafts present: $DRAFTS"
