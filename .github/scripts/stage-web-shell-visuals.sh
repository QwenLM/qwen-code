#!/usr/bin/env bash
# shellcheck disable=SC2154 # GITHUB_OUTPUT is runner-provided (invoked from web-shell-visuals.yml).
set -eo pipefail

base_touch_actions=0
base_current_layout='unknown'
base_include_session_list=0
sidebar_css='packages/web-shell/client/components/sidebar/WebShellSidebar.module.css'

_sidebar_width_state() {
  local file="$1"
  local awk_source
  [ -f "${file}" ] || {
    printf 'unknown\n'
    return
  }
  awk_source="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/stage-web-shell-layout.awk"
  awk -f "${awk_source}" "${file}" || printf 'unknown\n'
}

_inline_action_state() {
  local sidebar_tsx='packages/web-shell/client/components/sidebar/WebShellSidebar.tsx'
  local match_count declaration normalized assignment statement items
  [ -f "${sidebar_tsx}" ] || {
    printf 'unknown\n'
    return
  }
  match_count="$(grep -cF -- 'DEFAULT_INLINE_ACTION_ITEMS:' "${sidebar_tsx}" || true)"
  if [ "${match_count}" -ne 1 ]; then
    printf 'unknown\n'
    return
  fi
  declaration="$(grep -A2 -F -- 'DEFAULT_INLINE_ACTION_ITEMS:' "${sidebar_tsx}" || true)"
  normalized="${declaration//[[:space:]]/}"
  assignment="${normalized#*=}"
  statement="${assignment%%;*}"
  case "${statement}" in
    \[*\]) ;;
    *)
      printf 'unknown\n'
      return
      ;;
  esac
  items="${statement#\[}"
  items="${items%\]}"
  if [ -z "${items}" ]; then
    printf 'non-inline\n'
  elif [ "${items}" = "'pin'" ]; then
    printf 'legacy-pin\n'
  else
    printf 'unknown\n'
  fi
}

if [ -f 'packages/web-shell/client/components/sidebar/SessionActionSheet.tsx' ] && \
  grep -Fq -- 'useTouchSidebarActions(' 'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx'; then
  base_touch_actions=1
fi

# Unknown layouts must not silently select historical expectations.
layout_width_state="$(_sidebar_width_state "${sidebar_css}")"
inline_action_state="$(_inline_action_state)"
if [ "${layout_width_state}" = 'current' ] && \
  [ "${inline_action_state}" = 'non-inline' ]; then
  base_current_layout=1
elif [ "${layout_width_state}" = 'legacy' ] && \
  [ "${inline_action_state}" = 'legacy-pin' ]; then
  base_current_layout=0
fi
{
  echo "baseTouchActions=${base_touch_actions}"
  echo "baseCurrentLayout=${base_current_layout}"
} >> "${GITHUB_OUTPUT}"

# Validate coupled e2e inputs before any injection, so a new scenario
# cannot be paired with an older helper.
compatible_e2e_delta=1
# This is an independent shallow checkout, not a linked worktree:
# import the head object locally before trusting any comparison.
if ! git fetch --quiet --depth=1 --no-tags --no-recurse-submodules .. HEAD; then
  compatible_e2e_delta=0
  echo '::warning::could not import the PR head locally; preserving the base scenario and continuing with the available captures.'
else
  e2e_diff_status=0
  e2e_delta="$(git diff --name-only HEAD "$(git -C .. rev-parse HEAD)" -- packages/web-shell/client/e2e)" || e2e_diff_status=$?
  if [ "${e2e_diff_status}" -ne 0 ]; then
    compatible_e2e_delta=0
    echo "::warning::could not compare e2e inputs (status ${e2e_diff_status}); preserving the base scenario and helpers."
  elif [ -n "${e2e_delta}" ]; then
    e2e_status_diff_status=0
    e2e_status_delta="$(git diff --name-status HEAD "$(git -C .. rev-parse HEAD)" -- packages/web-shell/client/e2e)" || e2e_status_diff_status=$?
    if [ "${e2e_status_diff_status}" -ne 0 ]; then
      compatible_e2e_delta=0
      echo "::warning::could not compare e2e inputs (status ${e2e_status_diff_status}); preserving the base scenario and helpers."
    else
      # Allow wholly new supported scenarios/helpers (any subset), a standalone
      # deletion or update of mobile-session-list.spec.ts, or an updated mobile
      # scenario paired only with the newly added exec scenario.
      has_mobile_modify=0
      has_mobile_delete=0
      has_density_add=0
      delta_count=0
      while IFS=$'\t' read -r change_status changed_path; do
        delta_count=$((delta_count + 1))
        case "${change_status}:${changed_path}" in
          A:packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts | \
            A:packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts) ;;
          A:packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts)
            has_density_add=1
            ;;
          M:packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts)
            has_mobile_modify=1
            ;;
          D:packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts)
            has_mobile_delete=1
            ;;
          *)
            compatible_e2e_delta=0
            break
            ;;
        esac
      done <<< "${e2e_status_delta}"
      if [ "${has_mobile_modify}" -eq 1 ] && [ "${has_density_add}" -eq 1 ]; then
        compatible_e2e_delta=0
      fi
      if [ "${has_mobile_delete}" -eq 1 ] && [ "${delta_count}" -ne 1 ]; then
        compatible_e2e_delta=0
      fi
    fi
    if [ "${compatible_e2e_delta}" -eq 0 ]; then
      echo '::warning::coupled e2e changes preserve the available base scenario and helpers.'
    fi
  fi
fi

# Establish runtime compatibility before injecting a scenario into the
# rendered base. A missing head, a real production delta, or a failed
# comparison must not be repaired by injecting and then selecting that scenario.
if [ "${compatible_e2e_delta}" -eq 1 ]; then
  repo_diff_status=0
  git diff --quiet HEAD "$(git -C .. rev-parse HEAD)" -- . \
    ':!packages/web-shell/client/e2e' \
    ':!.github/workflows/web-shell-visuals.yml' \
    ':!.github/scripts/ci-runner-routing.test.mjs' \
    ':!.github/scripts/ci/classify-profile.mjs' \
    ':!.github/scripts/stage-web-shell-visuals.sh' \
    ':!.github/scripts/stage-web-shell-layout.awk' \
    ':!docs/design/2026-11-07-ephemeral-container-runners.md' \
    ':!docs/design/2026-11-07-ephemeral-container-runners.zh-CN.md' \
    ':!scripts/ci/ephemeral-runner/README.md' || repo_diff_status=$?
  if [ "${repo_diff_status}" -ne 0 ]; then
    compatible_e2e_delta=0
    if [ "${repo_diff_status}" -gt 1 ]; then
      echo "::warning::could not compare the remaining runtime inputs (status ${repo_diff_status}); preserving the base scenario."
    fi
  fi
fi

stage_missing_scenarios() {
  local scenario
  local failed_scenario=''
  local staging_failed=0
  local -a scenarios=(
    'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts'
    'packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts'
    'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts'
  )
  local -a injected=()

  for scenario in "${scenarios[@]}"; do
    if { [ -L "${scenario}" ] && [ ! -f "${scenario}" ]; } || [ -d "${scenario}" ]; then
      failed_scenario="${scenario}"
      staging_failed=1
      break
    fi
    if [ -f "../${scenario}" ] && [ ! -f "${scenario}" ]; then
      if ! mkdir -p "$(dirname "${scenario}")" || \
        ! cp "../${scenario}" "${scenario}.staging-tmp"; then
        failed_scenario="${scenario}"
        staging_failed=1
        break
      fi
    fi
  done

  if [ "${staging_failed}" -eq 0 ]; then
    for scenario in "${scenarios[@]}"; do
      if [ -f "${scenario}.staging-tmp" ]; then
        if mv -T -- "${scenario}.staging-tmp" "${scenario}"; then
          injected+=("${scenario}")
        else
          failed_scenario="${scenario}"
          staging_failed=1
          break
        fi
      fi
    done
  fi

  if [ "${staging_failed}" -ne 0 ]; then
    for scenario in "${scenarios[@]}"; do
      rm -f -- "${scenario}.staging-tmp"
    done
    for scenario in "${injected[@]}"; do
      rm -f -- "${scenario}"
    done
    echo "::warning::could not stage ${failed_scenario}; restored base files without mixing e2e inputs."
    return 1
  fi
}

if [ "${compatible_e2e_delta}" -eq 1 ] && ! stage_missing_scenarios; then
  compatible_e2e_delta=0
fi

# The base measured the current 85% layout and non-inline Pin, not
# this fixture's historical expectations. Backport this correction
# only when the base has the current layout contract and no other
# production/runtime delta; preserve the old scenario for older
# baselines and for PRs that change the UI itself.
# A deleted head scenario must not erase its historical base case.
# Backport only this one-file correction. Coupled e2e changes retain
# the base files rather than mixing a head spec with stale helpers.
if [ -f '../packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ] && \
  [ "${base_current_layout}" = '1' ] && [ "${compatible_e2e_delta}" -eq 1 ] && \
  [ "${repo_diff_status}" -eq 0 ]; then
    temporary='packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts.staging-tmp'
    if ! cp '../packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' \
      "${temporary}" || ! mv -T -- "${temporary}" \
      'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts'; then
      rm -f -- "${temporary}"
      echo '::warning::could not copy the corrected scenario; preserving the available base fixture.'
    fi
fi

# Copy success is not protocol compatibility; inspect the final fixture.
base_scenario_current_capable=0
if [ "${base_current_layout}" = '1' ] && \
  [ -f 'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ] && \
  grep -Fq -- 'WEB_SHELL_VISUALS_BASE_CURRENT_LAYOUT' \
    'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts'; then
  base_scenario_current_capable=1
fi

if [ -f 'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ] && \
  [ "${base_current_layout}" = '0' ]; then
  base_include_session_list=1
fi
if [ -f 'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ] && \
  [ "${base_current_layout}" = '1' ] && \
  [ "${base_scenario_current_capable}" -eq 1 ]; then
  base_include_session_list=1
fi
echo "baseIncludeSessionList=${base_include_session_list}" >> "${GITHUB_OUTPUT}"
