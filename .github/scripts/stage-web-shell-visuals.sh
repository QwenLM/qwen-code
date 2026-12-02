#!/usr/bin/env bash
set -eo pipefail

base_touch_actions=0
base_current_layout='unknown'
current_width_re='calc\(var\(--web-shell-sidebar-container-width,[[:space:]]*100vw\)[[:space:]]*\*[[:space:]]*0[.]85\)'
legacy_width_re='calc\(var\(--web-shell-sidebar-container-width,[[:space:]]*100vw\)[[:space:]]*\*[[:space:]]*0[.]70?\)'
if [ -f 'packages/web-shell/client/components/sidebar/SessionActionSheet.tsx' ] && \
  grep -Fq -- 'useTouchSidebarActions(' 'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx'; then
  base_touch_actions=1
fi
# Unknown layouts must not silently select historical expectations.
if [ -f 'packages/web-shell/client/components/sidebar/WebShellSidebar.module.css' ] && \
  grep -Eq -- "${current_width_re}" 'packages/web-shell/client/components/sidebar/WebShellSidebar.module.css' && \
  [ -f 'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx' ] && \
  ! grep -A2 -F -- 'DEFAULT_INLINE_ACTION_ITEMS:' 'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx' | grep -Fq -- "['pin']"; then
  base_current_layout=1
elif [ -f 'packages/web-shell/client/components/sidebar/WebShellSidebar.module.css' ] && \
  grep -Eq -- "${legacy_width_re}" 'packages/web-shell/client/components/sidebar/WebShellSidebar.module.css' && \
  grep -A2 -F -- 'DEFAULT_INLINE_ACTION_ITEMS:' 'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx' | grep -Fq -- "['pin']"; then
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
  elif [ -n "${e2e_delta}" ] && [ "${e2e_delta}" != 'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ] && \
    [ "${e2e_delta}" != $'packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts\npackages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ]; then
    e2e_status_diff_status=0
    e2e_status_delta="$(git diff --name-status HEAD "$(git -C .. rev-parse HEAD)" -- packages/web-shell/client/e2e)" || e2e_status_diff_status=$?
    if [ "${e2e_status_diff_status}" -ne 0 ]; then
      compatible_e2e_delta=0
      echo "::warning::could not compare e2e inputs (status ${e2e_status_diff_status}); preserving the base scenario and helpers."
    else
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
    fi
    if [ "${compatible_e2e_delta}" -eq 0 ]; then
      echo '::warning::coupled e2e changes preserve the available base scenario and helpers.'
    fi
  fi
fi

if [ "${compatible_e2e_delta}" -eq 1 ]; then
  for scenario in \
    'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' \
    'packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts' \
    'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts'; do
    if [ -f "../${scenario}" ] && [ ! -f "${scenario}" ]; then
      temporary="${scenario}.staging-tmp"
      if ! mkdir -p "$(dirname "${scenario}")" || \
        ! cp "../${scenario}" "${temporary}" || \
        ! mv -T -- "${temporary}" "${scenario}"; then
        rm -f -- "${temporary}"
        echo "::warning::could not stage ${scenario}; keeping the available base scenarios."
      fi
    fi
  done
fi

# The base measured the current 85% layout and non-inline Pin, not
# this fixture's historical expectations. Backport this correction
# only when the base has the current layout contract and no other
# production/runtime delta; preserve the old scenario for older
# baselines and for PRs that change the UI itself.
# A deleted head scenario must not erase its historical base case.
# Backport only this one-file correction. Coupled e2e changes retain
# the base files rather than mixing a head spec with stale helpers.
# Runtime aliases can cross package boundaries. Apart from this
# capture recipe, its meta-test and accompanying documentation, the
# rest of the repository must match the already-installed base.
if [ -f '../packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' ] && \
  [ "${base_current_layout}" = '1' ] && [ "${compatible_e2e_delta}" -eq 1 ]; then
  repo_diff_status=0
  git diff --quiet HEAD "$(git -C .. rev-parse HEAD)" -- . \
    ':!packages/web-shell/client/e2e' \
    ':!.github/workflows/web-shell-visuals.yml' \
    ':!.github/scripts/ci-runner-routing.test.mjs' \
    ':!.github/scripts/ci/classify-profile.mjs' \
    ':!.github/scripts/stage-web-shell-visuals.sh' \
    ':!docs/design/2026-11-07-ephemeral-container-runners.md' \
    ':!docs/design/2026-11-07-ephemeral-container-runners.zh-CN.md' \
    ':!scripts/ci/ephemeral-runner/README.md' || repo_diff_status=$?
  if [ "${repo_diff_status}" -gt 1 ]; then
    echo "::warning::could not compare the remaining runtime inputs (status ${repo_diff_status}); preserving the base scenario."
  elif [ "${repo_diff_status}" -eq 0 ]; then
    temporary='packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts.staging-tmp'
    if ! cp '../packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts' \
      "${temporary}" || ! mv -T -- "${temporary}" \
      'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts'; then
      rm -f -- "${temporary}"
      echo '::warning::could not copy the corrected scenario; preserving the available base fixture.'
    fi
  fi
fi
