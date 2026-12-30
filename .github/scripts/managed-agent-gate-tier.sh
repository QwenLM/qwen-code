#!/usr/bin/env bash
# shellcheck disable=SC2154 # COVERAGE/EVENT_NAME are injected by the 'Choose the tier' step env in managed-agent-gate.yml; GITHUB_OUTPUT is runner-provided.
# Choose the Managed Agent tier and print it to GITHUB_OUTPUT.
# Full SDK Java coverage runs via sdk-java.yml (nightly schedule, manual
# workflow_dispatch, and release-sdk-java.yml) rather than on PR approvals.
set -euo pipefail

tier=none
if [[ "${COVERAGE}" != 'none' ]]; then
  case "${EVENT_NAME}" in
    pull_request | push | merge_group)
      if [[ "${COVERAGE}" == 'java' || "${COVERAGE}" == 'both' ]]; then
        tier=fast
      fi
      ;;
  esac
fi
echo "tier=${tier}" >> "${GITHUB_OUTPUT}"
