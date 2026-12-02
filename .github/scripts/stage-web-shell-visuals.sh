#!/usr/bin/env bash
set -eo pipefail

base_touch_actions=0
base_current_layout='unknown'
base_include_session_list=0
sidebar_css='packages/web-shell/client/components/sidebar/WebShellSidebar.module.css'

_css_rule_matches() {
  local regex="$1"
  local file="$2"
  local awk_source
  [ -f "${file}" ] || return 1
  awk_source="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/stage-web-shell-layout.awk"
  local -a mode=()
  if [ -n "${3:-}" ]; then
    mode=(-v selector_kind_filter="$3")
  fi
  awk "${mode[@]}" -f "${awk_source}" "${file}" | grep -E -- "${regex}" >/dev/null
}

current_width_re='calc\(var\(--web-shell-sidebar-container-width,[[:space:]]*100vw\)[[:space:]]*\*[[:space:]]*0[.]85\)'
legacy_width_re='calc\(var\(--web-shell-sidebar-container-width,[[:space:]]*100vw\)[[:space:]]*\*[[:space:]]*0[.]70?\)'

_inline_action_state() {
  local declaration normalized assignment items
  [ -f 'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx' ] || {
    printf 'unknown\n'
    return
  }
  declaration="$(grep -A2 -F -- 'DEFAULT_INLINE_ACTION_ITEMS:' \
    'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx' || true)"
  normalized="${declaration//[[:space:]]/}"
  assignment="${normalized#*=}"
  case "${assignment}" in
    *\[*]*) ;;
    *)
      printf 'unknown\n'
      return
      ;;
  esac
  items="${assignment#*\[}"
  if [ "${items}" = "${assignment}" ]; then
    printf 'unknown\n'
    return
  fi
  items="${items%%\]*}"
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

current_width_matches=0
legacy_width_matches=0
if _css_rule_matches '(^|[[:space:]])@media([[:space:]]|\()' "${sidebar_css}"; then
  if _css_rule_matches "${current_width_re}" "${sidebar_css}" coarse; then
    current_width_matches=1
    if _css_rule_matches "${legacy_width_re}" "${sidebar_css}" coarse; then
      legacy_width_matches=1
    fi
  elif _css_rule_matches "${legacy_width_re}" "${sidebar_css}" root; then
    legacy_width_matches=1
  fi
else
  if _css_rule_matches "${current_width_re}" "${sidebar_css}" root; then
    current_width_matches=1
  fi
  if _css_rule_matches "${legacy_width_re}" "${sidebar_css}" root; then
    legacy_width_matches=1
  fi
fi

# Unknown layouts must not silently select historical expectations.
inline_action_state="$(_inline_action_state)"
if [ "${current_width_matches}" -eq 1 ] && \
  [ "${legacy_width_matches}" -eq 0 ] && \
  [ "${inline_action_state}" = 'non-inline' ]; then
  base_current_layout=1
elif [ "${legacy_width_matches}" -eq 1 ] && \
  [ "${current_width_matches}" -eq 0 ] && \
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
      case "${e2e_delta}" in
        packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts) ;;
        $'packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts\npackages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts')
          if [ "${e2e_status_delta}" != $'A\tpackages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts\nM\tpackages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ] && \
            [ "${e2e_status_delta}" != $'M\tpackages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts\nA\tpackages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts' ]; then
            compatible_e2e_delta=0
          fi
          ;;
        *)
          # Only wholly new, known scenarios/helpers can be added together;
          # a modified dependency must not be mixed with the base.
          while IFS=$'\t' read -r change_status changed_path; do
            case "${change_status}:${changed_path}" in
              A:packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts | \
                A:packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts | \
                A:packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts) ;;
              *)
                compatible_e2e_delta=0
                break
                ;;
            esac
          done <<< "${e2e_status_delta}"
          ;;
      esac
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
