#!/usr/bin/env bash
# shellcheck disable=SC2154 # RELEASE_TAG/RELEASE_VERSION/NPM_TAG/IS_DRY_RUN/labels/*_RESULT etc. are injected by the invoking steps' env blocks in release.yml (and the chrome-extension/vscode-companion release workflows); GITHUB_OUTPUT/GITHUB_REPOSITORY/GITHUB_SERVER_URL/RUNNER_TEMP are runner-provided.
# Fail closed like the sibling runners in this directory. Without pipefail a
# connection-level `gh` failure inside a `gh ... | jq ...` substitution reads as
# an empty result (jq exits 0 on empty input), which sent notify-failure down
# its create-a-new-issue branch and past all three issue-reuse guards.
# Per-command failures stay tolerated: every `|| ...` below attaches to a whole
# command rather than to a pipeline leg, so it keeps working under pipefail.
set -eo pipefail

step="${1:?usage: run-release-step.sh <step>}"

commit_release_version() {
  git add package.json pnpm-lock.yaml packages/*/package.json packages/channels/*/package.json integrations/*/package.json integrations/*/qwen-extension.json
  if git diff --staged --quiet; then
    echo "No version changes to commit"
  else
    # Preserve the source commit's committer timestamp so tag builds in
    # release-managed-runtime.yml derive the exact same outputTimestamp as the
    # parallel build_managed_runtime job on release_sha, keeping single-channel
    # backfills bit-for-bit reproducible.
    local source_commit_timestamp
    source_commit_timestamp="$(git show -s --format=%cI HEAD)"
    GIT_COMMITTER_DATE="${source_commit_timestamp}" git commit -m "chore(release): ${RELEASE_TAG}"
  fi
}

publish_package() {
  local directory="$1"
  (
    cd "${directory}"
    local package_name
    local -a publish_args
    package_name="$(node -p "require('./package.json').name")"
    publish_args=(--access public "--tag=${NPM_TAG}")
    if [[ "${IS_DRY_RUN}" == "true" ]]; then
      publish_args+=(--dry-run)
    elif npm view "${package_name}@${RELEASE_VERSION}" version >/dev/null 2>&1; then
      echo "::notice::${package_name}@${RELEASE_VERSION} already published; skipping"
      exit 0
    fi
    # npm, not pnpm: pnpm's packer writes 0644 for every entry outside `bin`, so
    # the generated CLI's `vendor/ripgrep/*/rg` lost the exec bit that
    # copy_bundle_assets.js restores on purpose — a fresh install then could not
    # spawn the bundled ripgrep at all (#12668). npm keeps the working-tree mode.
    # Only this generated package needs it; the workspace loop stays on pnpm.
    npm publish --provenance "${publish_args[@]}"
  )
}

post_reconcile_skip_comment() {
  local issue_number="$1"
  local issue_url="$2"
  local release_version="$3"
  local skip_reason="$4"
  local body_file
  body_file="$(mktemp)"
  cat > "${body_file}" <<BODY
The release completed successfully on a later attempt of this run.

Release tag: ${release_version}
Run: ${DETAILS_URL} (attempt ${RUN_ATTEMPT:-unknown})

${skip_reason}
BODY
  gh issue comment "${issue_number}" --repo "${GH_REPO}" --body-file "${body_file}" || {
    echo "::warning::Failed to comment on ${issue_url}; leaving it open."
  }
  rm -f "${body_file}"
}

compute_sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

compute_sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  else
    shasum -a 256 | awk '{print $1}'
  fi
}

setup_pinned_ossutil() {
  local tmp_dir="$1"
  local ossutil_config="$2"

  if [[ -z "${ALIBABA_CLOUD_ACCESS_KEY_ID:-}" || -z "${ALIBABA_CLOUD_ACCESS_KEY_SECRET:-}" || -z "${ALIBABA_CLOUD_SECURITY_TOKEN:-}" ]]; then
    echo "::error::Missing Aliyun STS credentials from OIDC authentication. Set ALIYUN_OIDC_PROVIDER_ARN and ALIYUN_OSS_ROLE_ARN in the production-release environment variables."
    exit 1
  fi

  local sts_key_id="${ALIBABA_CLOUD_ACCESS_KEY_ID}"
  local sts_key_secret="${ALIBABA_CLOUD_ACCESS_KEY_SECRET}"
  local sts_security_token="${ALIBABA_CLOUD_SECURITY_TOKEN}"

  # The pinned action exports all three aliases job-wide. Scrub them from
  # GITHUB_ENV and the exported environment before spawning curl/unzip/node so
  # neither download tools nor later steps ever inherit Aliyun STS credentials.
  local -a sts_env=(
    ALIBABA_CLOUD_ACCESS_KEY_ID ALIBABA_CLOUD_ACCESS_KEY_SECRET ALIBABA_CLOUD_SECURITY_TOKEN
    ALICLOUD_ACCESS_KEY ALICLOUD_SECRET_KEY ALICLOUD_SECURITY_TOKEN
    ALIBABACLOUD_ACCESS_KEY_ID ALIBABACLOUD_ACCESS_KEY_SECRET ALIBABACLOUD_SECURITY_TOKEN
  )
  printf '%s=\n' "${sts_env[@]}" >> "${GITHUB_ENV:?}"
  unset "${sts_env[@]}"

  local ossutil_url="${OSSUTIL_URL:-https://gosspublic.alicdn.com/ossutil/1.7.19/ossutil-v1.7.19-linux-amd64.zip}"
  local ossutil_sha256="${OSSUTIL_SHA256:-dcc512e4a893e16bbee63bc769339d8e56b21744fd83c8212a9d8baf28767343}"

  # This hands ossutil the STS token, and the self-hosted pool keeps $HOME and
  # PATH between jobs, so run only the pinned, checksum-verified download from
  # this job's temp dir — never an ambient binary, and install nothing global.
  curl -fsSL --connect-timeout 15 --max-time 300 "${ossutil_url}" -o "${tmp_dir}/ossutil.zip"
  local actual_sha256
  actual_sha256="$(compute_sha256_file "${tmp_dir}/ossutil.zip")"
  if [[ "${actual_sha256}" != "${ossutil_sha256}" ]]; then
    echo "::error::ossutil archive SHA-256 mismatch: expected ${ossutil_sha256}, got ${actual_sha256}"
    exit 1
  fi
  unzip -q "${tmp_dir}/ossutil.zip" -d "${tmp_dir}/unzipped"
  local ossutil_path
  ossutil_path="$(find "${tmp_dir}/unzipped" -type f \( -name 'ossutil' -o -name 'ossutil64' \) -print -quit)"
  if [[ -z "${ossutil_path}" ]]; then
    echo "::error::ossutil binary not found in downloaded archive"
    exit 1
  fi
  local ossutil_bin="${tmp_dir}/bin/ossutil"
  mkdir -p "${tmp_dir}/bin"
  install -m 0755 "${ossutil_path}" "${ossutil_bin}"
  export PATH="${tmp_dir}/bin:${PATH}" # the publisher spawns `ossutil` by name

  # Retain the pre-existing `ossutil config -i/-k/-t` invocation pinned by
  # scripts/tests/publish-export-renderer-oss.test.js. Note that
  # publish-managed-runtime-oss runs exclusively inside the ephemeral
  # GitHub-hosted `publish` VM (no concurrent tenants), and STS env vars are
  # already scrubbed above before spawning any child process.
  (
    umask 077
    "${ossutil_bin}" config \
      -e 'https://oss-cn-hangzhou.aliyuncs.com' \
      -i "${sts_key_id}" \
      -k "${sts_key_secret}" \
      -t "${sts_security_token}" \
      -L EN \
      -c "${ossutil_config}"
  )
}

draft_release_ownership_marker() {
  local target_branch="$1"
  local source_sha="$2"
  printf '<!-- qwen-release-draft: workflow=release.yml target=%s source=%s -->' \
    "${target_branch}" "${source_sha}"
}

collect_release_assets() {
  local has_runtime="$1"
  local runtime_dir="$2"
  local release_version="$3"
  local had_nullglob=0
  shopt -q nullglob && had_nullglob=1
  shopt -s nullglob

  RELEASE_ASSETS=()
  if [[ ! -s dist/cli.js ]]; then
    (( had_nullglob )) || shopt -u nullglob
    echo "::error::Release asset missing or empty: dist/cli.js"
    exit 1
  fi
  RELEASE_ASSETS+=(dist/cli.js)

  local -a standalone_archives=(dist/standalone/qwen-code-*)
  if (( ${#standalone_archives[@]} == 0 )); then
    (( had_nullglob )) || shopt -u nullglob
    echo "::error::No standalone release archives matched dist/standalone/qwen-code-*"
    exit 1
  fi
  local archive
  for archive in "${standalone_archives[@]}"; do
    if [[ ! -f "${archive}" || ! -s "${archive}" ]]; then
      (( had_nullglob )) || shopt -u nullglob
      echo "::error::Standalone archive missing or empty: ${archive}"
      exit 1
    fi
    RELEASE_ASSETS+=("${archive}")
  done

  if [[ ! -s dist/standalone/SHA256SUMS ]]; then
    (( had_nullglob )) || shopt -u nullglob
    echo "::error::Release checksum file missing or empty: dist/standalone/SHA256SUMS"
    exit 1
  fi
  RELEASE_ASSETS+=(dist/standalone/SHA256SUMS)

  if [[ "${has_runtime}" == "true" ]]; then
    local runtime_base="qwen-managed-agent-server-${release_version:?}.jar"
    local runtime_jar="${runtime_dir:?}/${runtime_base}"
    local runtime_sha="${runtime_jar}.sha256"
    if [[ ! -s "${runtime_jar}" || ! -s "${runtime_sha}" ]]; then
      (( had_nullglob )) || shopt -u nullglob
      echo "::error::Managed runtime release asset missing or empty in ${runtime_dir}"
      exit 1
    fi
    RELEASE_ASSETS+=("${runtime_jar}" "${runtime_sha}")
  fi

  (( had_nullglob )) || shopt -u nullglob
}

verify_draft_release_assets() {
  local release_json="$1"
  local out_manifest_file="$2"
  local expected_manifest_file="$3"
  shift 3
  local -a assets=("$@")

  if (( ${#assets[@]} == 0 )); then
    echo "::error::Expected at least one release asset for ${RELEASE_TAG}."
    exit 1
  fi

  local -a expected_basenames=()
  local local_file asset_name
  for local_file in "${assets[@]}"; do
    if [[ ! -f "${local_file}" || ! -s "${local_file}" ]]; then
      echo "::error::Local release asset missing or empty: ${local_file}"
      exit 1
    fi
    expected_basenames+=("$(basename "${local_file}")")
  done

  local expected_names unique_expected_names actual_names
  expected_names="$(printf '%s\n' "${expected_basenames[@]}" | sort)"
  unique_expected_names="$(printf '%s\n' "${expected_basenames[@]}" | sort -u)"
  if [[ "${expected_names}" != "${unique_expected_names}" ]]; then
    echo "::error::Duplicate release asset basenames detected for ${RELEASE_TAG}."
    exit 1
  fi
  actual_names="$(jq -r '(.assets // [])[].name' <<< "${release_json}" | sort)"
  if [[ "${actual_names}" != "${expected_names}" ]]; then
    echo "::error::Draft release ${RELEASE_TAG} assets do not match the expected asset set."
    echo "Expected assets:" >&2
    printf '%s\n' "${expected_names}" >&2
    echo "Actual draft assets:" >&2
    printf '%s\n' "${actual_names}" >&2
    exit 1
  fi

  local manifest_entries=""
  local entry expected_size matches asset_state actual_size asset_id local_digest remote_digest
  for local_file in "${assets[@]}"; do
    asset_name="$(basename "${local_file}")"
    expected_size="$(wc -c < "${local_file}" | tr -d '[:space:]')"
    matches="$(jq -c --arg name "${asset_name}" '[(.assets // [])[] | select(.name == $name)]' <<< "${release_json}")"
    if [[ "$(jq -r 'length' <<< "${matches}")" != "1" ]]; then
      echo "::error::Draft release ${RELEASE_TAG} is missing unique asset ${asset_name}."
      exit 1
    fi
    asset_state="$(jq -r '.[0].state // ""' <<< "${matches}")"
    actual_size="$(jq -r '.[0].size // ""' <<< "${matches}")"
    asset_id="$(jq -r '.[0].id // ""' <<< "${matches}")"
    if [[ "${asset_state}" != "uploaded" ]]; then
      echo "::error::Draft release asset ${asset_name} has state '${asset_state}', expected 'uploaded'."
      exit 1
    fi
    if [[ "${actual_size}" != "${expected_size}" ]]; then
      echo "::error::Draft release asset ${asset_name} size mismatch: expected ${expected_size}, got ${actual_size}."
      exit 1
    fi
    if [[ ! "${asset_id}" =~ ^[0-9]+$ ]]; then
      echo "::error::Draft release asset ${asset_name} has invalid asset id '${asset_id}'."
      exit 1
    fi
    local_digest="sha256:$(compute_sha256_file "${local_file}")"
    remote_digest="$(jq -r '.[0].digest // empty' <<< "${matches}")"
    if [[ -z "${remote_digest}" ]]; then
      remote_digest="sha256:$(gh api -H 'Accept: application/octet-stream' "repos/${GITHUB_REPOSITORY}/releases/assets/${asset_id}" | compute_sha256_stdin)"
    fi
    if [[ "${remote_digest}" != "${local_digest}" ]]; then
      echo "::error::Draft release asset ${asset_name} digest mismatch: expected ${local_digest}, got ${remote_digest}."
      exit 1
    fi
    entry="$(
      jq -cn \
        --arg name "${asset_name}" \
        --argjson id "${asset_id}" \
        --argjson size "${expected_size}" \
        --arg digest "${remote_digest}" \
        '{name: $name, id: $id, size: $size, digest: $digest}'
    )"
    manifest_entries+="${entry}"$'\n'
    echo "Verified draft GitHub Release asset ${asset_name} (id=${asset_id}, ${expected_size} bytes, ${remote_digest})."
  done

  jq -s 'sort_by(.name)' <<< "${manifest_entries}" > "${out_manifest_file}"

  if [[ -n "${expected_manifest_file}" ]]; then
    if ! diff -u "${expected_manifest_file}" "${out_manifest_file}" >/dev/null; then
      echo "::error::Draft release ${RELEASE_TAG} assets changed between staging and final publish; refusing to publish."
      diff -u "${expected_manifest_file}" "${out_manifest_file}" >&2 || true
      exit 1
    fi
  fi
}

query_github_api_json() {
  local api_path="$1"
  local jq_validator="$2"
  local retry_delay="${GATE_API_RETRY_SECONDS:-5}"
  local response=""
  local attempt
  for attempt in 1 2 3; do
    if response="$(gh api "${api_path}")" \
      && jq -e "${jq_validator}" <<< "${response}" >/dev/null 2>&1; then
      printf '%s\n' "${response}"
      return 0
    fi
    if [[ "${attempt}" -lt 3 ]]; then
      echo "::warning::Failed to query ${api_path} (attempt ${attempt} of 3); retrying in ${retry_delay}s..." >&2
      if [[ "${retry_delay}" != "0" ]]; then
        sleep "${retry_delay}"
      fi
    fi
  done
  echo "::error::Could not verify Managed Agent gate status via ${api_path} after 3 attempts." >&2
  return 1
}

query_managed_agent_gate_runs() {
  query_github_api_json "$1" 'type == "object" and (.workflow_runs | type == "array")'
}

classify_managed_agent_gate_run() {
  local run_id="$1"
  local jobs_json
  # Command substitutions reset `errexit` in Bash unless `inherit_errexit` is
  # set, so handle API query failure explicitly instead of relying on `set -e`.
  if ! jobs_json="$(query_github_api_json "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}/jobs?per_page=100" 'type == "object" and (.jobs | type == "array")')"; then
    printf 'error\n'
    return 1
  fi
  if jq -e '[(.jobs // [])[] | select((.name | test("^SDK Java \\((fast|full)\\)")) and (.conclusion != "skipped"))] | length > 0' <<< "${jobs_json}" >/dev/null; then
    printf 'executed\n'
  else
    printf 'skipped\n'
  fi
}

classify_managed_agent_coverage() {
  local scope_script="$1"
  GATE_SCOPE_SCRIPT="${scope_script}" node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const { managedAgentCoverage } = await import(pathToFileURL(process.env.GATE_SCOPE_SCRIPT).href);
    process.stdout.write(`${managedAgentCoverage(readFileSync(0, "utf8").split("\0"))}\n`);
  '
}

ensure_local_commit() {
  local sha="$1"
  if [[ ! "${sha}" =~ ^[0-9a-f]{40}$ ]]; then
    return 1
  fi
  if [[ "$(git rev-parse --verify --quiet "${sha}^{commit}" 2>/dev/null || true)" == "${sha}" ]]; then
    return 0
  fi

  local retry_delay="${GATE_API_RETRY_SECONDS:-5}"
  local attempt
  for attempt in 1 2 3; do
    if git fetch --no-tags --depth=1 origin "${sha}" >&2 \
      && [[ "$(git rev-parse --verify --quiet "${sha}^{commit}" 2>/dev/null || true)" == "${sha}" ]]; then
      return 0
    fi
    if [[ "${attempt}" -lt 3 ]]; then
      echo "::warning::Failed to fetch commit ${sha} locally (attempt ${attempt} of 3); retrying in ${retry_delay}s..." >&2
      if [[ "${retry_delay}" != "0" ]]; then
        sleep "${retry_delay}"
      fi
    fi
  done
  return 1
}

verify_no_uncovered_java_diff() {
  local ancestor_sha="$1"
  local release_sha="$2"
  local scope_script
  scope_script="$(dirname "$0")/managed-agent-gate-scope.mjs"
  if [[ ! -f "${scope_script}" ]]; then
    echo "::error::Managed Agent gate scope helper missing at ${scope_script}; cannot verify coverage between ${ancestor_sha} and ${release_sha}."
    exit 1
  fi

  local compare_json compare_status file_count coverage diff_file
  compare_json="$(query_github_api_json "repos/${GITHUB_REPOSITORY}/compare/${ancestor_sha}...${release_sha}" 'type == "object" and (.files | type == "array")')"
  compare_status="$(jq -r '.status // ""' <<< "${compare_json}")"
  if [[ "${compare_status}" != "ahead" && "${compare_status}" != "identical" ]]; then
    echo "::error::Unexpected compare status '${compare_status}' for ${ancestor_sha}...${release_sha}; cannot verify ancestor coverage."
    exit 1
  fi
  file_count="$(jq -r '.files | length' <<< "${compare_json}")"
  if [[ "${file_count}" -ge 300 ]]; then
    echo "::notice::Compare ${ancestor_sha}...${release_sha} returned ${file_count} files (GitHub API 300-file truncation cap); falling back to local git diff to verify Java coverage."
    if ! ensure_local_commit "${ancestor_sha}" || ! ensure_local_commit "${release_sha}"; then
      echo "::error::Compare ${ancestor_sha}...${release_sha} returned ${file_count} files (GitHub API 300-file truncation cap) and local git diff fallback could not fetch required commits; cannot guarantee no uncovered Java changes exist."
      exit 1
    fi
    diff_file="$(mktemp)"
    if ! git diff --no-renames --name-only -z "${ancestor_sha}" "${release_sha}" -- > "${diff_file}"; then
      rm -f "${diff_file}"
      echo "::error::Compare ${ancestor_sha}...${release_sha} returned ${file_count} files (GitHub API 300-file truncation cap) and local git diff failed; cannot guarantee no uncovered Java changes exist."
      exit 1
    fi
    if ! coverage="$(classify_managed_agent_coverage "${scope_script}" < "${diff_file}")"; then
      rm -f "${diff_file}"
      echo "::error::Failed to classify local git diff coverage between ${ancestor_sha} and ${release_sha}."
      exit 1
    fi
    rm -f "${diff_file}"
  else
    coverage="$(
      jq -j '.files[] | (.filename // empty), "\u0000", (if .previous_filename then (.previous_filename + "\u0000") else "" end)' <<< "${compare_json}" \
        | classify_managed_agent_coverage "${scope_script}"
    )"
  fi

  case "${coverage}" in
    none | daemon | background)
      return 0
      ;;
    java | both)
      echo "::error::Uncovered Java-affecting changes (coverage=${coverage}) exist between ancestor ${ancestor_sha} and ${release_sha} with no passing Managed Agent Java gate covering them."
      exit 1
      ;;
    *)
      echo "::error::Unexpected Managed Agent scope coverage '${coverage}' for ${ancestor_sha}...${release_sha}."
      exit 1
      ;;
  esac
}

verify_inherited_java_gate_on_first_parent() {
  local release_sha="$1"
  local require_inherited_gate="$2"
  local reason="$3"

  local main_runs_json main_runs_count
  main_runs_json="$(query_managed_agent_gate_runs "repos/${GITHUB_REPOSITORY}/actions/workflows/managed-agent-gate.yml/runs?branch=main&event=push&per_page=30")"
  main_runs_count="$(jq -r '.workflow_runs | length' <<< "${main_runs_json}")"

  local max_pages="${GATE_FIRST_PARENT_MAX_PAGES:-4}"
  local cursor="${release_sha}"
  local seen_shas=" ${release_sha} "
  local page commits_json chain_lines ancestor_sha parent_sha last_parent_sha
  local cand_run cand_runs_json cand_id cand_status cand_conclusion cand_url cand_java_state

  for (( page = 1; page <= max_pages; page++ )); do
    [[ -n "${cursor}" ]] || break
    commits_json="$(query_github_api_json "repos/${GITHUB_REPOSITORY}/commits?sha=${cursor}&per_page=30" 'type == "array"')"
    chain_lines="$(
      jq -r --arg start "${cursor}" '
        (map({(.sha): ((.parents[0].sha) // "")}) | add // {}) as $pmap
        | def walk($sha; $seen):
            if ($sha == "" or ($seen[$sha] // false) or ($pmap | has($sha) | not)) then []
            else [{sha: $sha, parent: $pmap[$sha]}] + walk($pmap[$sha]; $seen + {($sha): true})
            end;
        walk($start; {})[] | "\(.sha)\t\(.parent)"
      ' <<< "${commits_json}"
    )"
    [[ -n "${chain_lines}" ]] || break

    last_parent_sha=""
    while IFS=$'\t' read -r ancestor_sha parent_sha; do
      [[ -n "${ancestor_sha}" ]] || continue
      last_parent_sha="${parent_sha}"
      if [[ "${page}" -eq 1 && "${ancestor_sha}" == "${release_sha}" ]]; then
        continue
      fi
      if [[ "${seen_shas}" == *" ${ancestor_sha} "* ]]; then
        last_parent_sha=""
        break
      fi
      seen_shas+="${ancestor_sha} "

      cand_run="$(
        jq -c --arg sha "${ancestor_sha}" '
          [(.workflow_runs // [])[] | select(.head_sha == $sha and .event == "push" and .head_branch == "main")]
          | sort_by(.created_at) | reverse | .[0] // empty
        ' <<< "${main_runs_json}"
      )"
      if [[ -z "${cand_run}" && ( "${main_runs_count}" -ge 30 || "${GATE_ALWAYS_QUERY_ANCESTOR_RUNS:-false}" == "true" ) ]]; then
        cand_runs_json="$(query_managed_agent_gate_runs "repos/${GITHUB_REPOSITORY}/actions/workflows/managed-agent-gate.yml/runs?head_sha=${ancestor_sha}&event=push&per_page=10")"
        cand_run="$(
          jq -c '
            [(.workflow_runs // [])[] | select(.event == "push" and .head_branch == "main")]
            | sort_by(.created_at) | reverse | .[0] // empty
          ' <<< "${cand_runs_json}"
        )"
      fi
      [[ -n "${cand_run}" ]] || continue

      cand_id="$(jq -r '.id' <<< "${cand_run}")"
      cand_status="$(jq -r '.status // "unknown"' <<< "${cand_run}")"
      cand_conclusion="$(jq -r '.conclusion // "null"' <<< "${cand_run}")"
      cand_url="$(jq -r '.html_url // ""' <<< "${cand_run}")"

      if [[ "${cand_status}" != "completed" || "${cand_conclusion}" != "success" ]]; then
        echo "::error::${reason}; inherited main Managed Agent gate run ${cand_id} on first-parent ancestor ${ancestor_sha} is not green (status=${cand_status}, conclusion=${cand_conclusion}, url=${cand_url}). Wait for it to pass or fix main before cutting a release (or pass force_skip_tests=true for an emergency override)."
        exit 1
      fi

      cand_java_state="$(classify_managed_agent_gate_run "${cand_id}")"
      case "${cand_java_state}" in
        executed)
          verify_no_uncovered_java_diff "${ancestor_sha}" "${release_sha}"
          echo "${reason}; inherited Managed Agent Java gate passed on first-parent ancestor ${ancestor_sha} (run ${cand_id}: ${cand_url}) with no uncovered Java changes."
          return 0
          ;;
        skipped)
          ;;
        *)
          echo "::error::Could not determine Java job execution state for Managed Agent gate run ${cand_id}."
          exit 1
          ;;
      esac
    done <<< "${chain_lines}"

    cursor="${last_parent_sha}"
  done

  if [[ "${require_inherited_gate}" != "true" ]]; then
    echo "::notice::${reason}; no inherited main Managed Agent Java gate run found for non-main ref (${release_sha}); build_managed_runtime will verify packaging and surface parity."
    return 0
  fi

  echo "::error::${reason}, but no completed main Managed Agent Java gate run executing SDK Java (fast|full) could be verified on the first-parent history of ${release_sha}."
  exit 1
}

case "${step}" in
  set-flags)
    release_is_nightly="false"
    if [[ "${CRON}" == "0 21 * * *" || "${CREATE_NIGHTLY_RELEASE}" == "true" ]]; then
      release_is_nightly="true"
    fi
    echo "is_nightly=${release_is_nightly}" >> "${GITHUB_OUTPUT}"

    release_is_preview="false"
    if [[ "${CRON}" == "0 17 * * 2" || "${CREATE_PREVIEW_RELEASE}" == "true" ]]; then
      release_is_preview="true"
    fi
    echo "is_preview=${release_is_preview}" >> "${GITHUB_OUTPUT}"

    release_is_dry_run="false"
    if [[ "${DRY_RUN_INPUT}" == "true" ]]; then
      release_is_dry_run="true"
    fi
    echo "is_dry_run=${release_is_dry_run}" >> "${GITHUB_OUTPUT}"
    ;;

  resolve-commit)
    echo "release_sha=$(git rev-parse HEAD)" >> "${GITHUB_OUTPUT}"
    ;;

  resolve-version)
    if [[ "$(git rev-parse --is-shallow-repository 2>/dev/null || true)" == "true" ]]; then
      for attempt in 1 2 3; do
        if git fetch --depth=1 --filter=tree:0 --no-tags origin '+refs/tags/v*:refs/tags/v*'; then
          break
        fi
        if [[ "${attempt}" -eq 3 ]]; then
          echo "::error::Failed to fetch version tags for release version resolution."
          exit 1
        fi
        sleep 2
      done
    fi

    version_args=()
    if [[ "${IS_NIGHTLY}" == "true" ]]; then
      version_args+=(--type=nightly)
    elif [[ "${IS_PREVIEW}" == "true" ]]; then
      version_args+=(--type=preview)
      if [[ -n "${MANUAL_VERSION}" ]]; then
        manual_clean="${MANUAL_VERSION#v}"
        if [[ "${manual_clean}" =~ ^[0-9]+\.[0-9]+\.[0-9]+-preview\.[0-9]+$ ]]; then
          version_args+=("--preview_version_override=${manual_clean}")
        elif [[ "${manual_clean}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
          version_args+=("--preview_version_override=${manual_clean}-preview.0")
        else
          echo "::error::For preview releases, version must be X.Y.Z or X.Y.Z-preview.N; got ${MANUAL_VERSION}"
          exit 1
        fi
      fi
    else
      version_args+=(--type=stable)
      if [[ -n "${MANUAL_VERSION}" ]]; then
        version_args+=("--stable_version_override=${MANUAL_VERSION}")
      fi
    fi

    version_json=$(node scripts/get-release-version.js "${version_args[@]}")
    echo "RELEASE_TAG=$(echo "$version_json" | jq -r .releaseTag)" >> "$GITHUB_OUTPUT"
    echo "RELEASE_VERSION=$(echo "$version_json" | jq -r .releaseVersion)" >> "$GITHUB_OUTPUT"
    echo "NPM_TAG=$(echo "$version_json" | jq -r .npmTag)" >> "$GITHUB_OUTPUT"
    echo "PREVIOUS_RELEASE_TAG=$(echo "$version_json" | jq -r .previousReleaseTag)" >> "$GITHUB_OUTPUT"
    ;;

  pack-build)
    build_paths=('dist' 'packages/web-templates/src/generated')
    if [[ -d 'dist-native' ]]; then
      build_paths+=('dist-native')
    fi
    base_path_count=${#build_paths[@]}
    while IFS= read -r -d '' path; do
      build_paths+=("${path}")
    done < <(find packages integrations -type d -name node_modules -prune -o -type d -name dist -prune -print0)
    printf '%s\n' "${build_paths[@]}"
    [[ ${#build_paths[@]} -gt ${base_path_count} ]] || {
      echo "::error::Pack Build Outputs found no build outputs beyond the hardcoded paths."
      exit 1
    }
    archive_path="${RUNNER_TEMP}/release-build.tar.xz"
    XZ_OPT="${XZ_OPT:--3 -T2}" tar \
      --exclude='*.tsbuildinfo' \
      --exclude=packages/{cli/dist/src,core/dist/src,serve/dist}/'*.test.'{js,js.map,d.ts,d.ts.map} \
      -cJf "${archive_path}" "${build_paths[@]}"
    du -h "${archive_path}" || true
    archive_sha256="$(compute_sha256_file "${archive_path}")"
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
      printf 'build_artifact_sha256=%s\n' "${archive_sha256}" >> "${GITHUB_OUTPUT}"
    fi
    if [[ "${RUNNER_ENVIRONMENT:-}" == 'self-hosted' ]]; then
      script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
      if [[ -f "${script_dir}/release-build-cache.sh" ]]; then
        bash "${script_dir}/release-build-cache.sh" seed "${archive_path}" "${archive_sha256}" \
          || echo "::warning::Failed to seed host-local release build cache; consumers will download normally."
      fi
    fi
    ;;

  verify-package)
    npm run bundle
    test -f dist/review-sources.sha256 || {
      echo "::error::review source stamp missing — see the copy_bundle_assets warning above"
      exit 1
    }
    npm run prepare:package
    ;;

  prepare-release-branch)
    git config user.name "github-actions[bot]"
    git config user.email "github-actions[bot]@users.noreply.github.com"
    git config core.hooksPath .husky

    release_branch_name="release/${RELEASE_TAG}"
    git switch -c "${release_branch_name}"
    echo "BRANCH_NAME=${release_branch_name}" >> "${GITHUB_OUTPUT}"
    npm run release:version "${RELEASE_VERSION}"
    ;;

  push-release-branch)
    release_branch_name="${BRANCH_NAME:?}"
    commit_release_version
    if [[ "${IS_DRY_RUN}" == "false" ]]; then
      # A release branch left behind by an earlier attempt means this version
      # may be partially published. Resume it instead of force-pushing over
      # it: when the regenerated tree matches the branch tip, reuse that
      # commit so the publish step can skip already-published packages and
      # ship the rest. A divergent tree is a different release under the same
      # version and stays refused. This restores the retry semantics the
      # push-time "already shipped" guard (#9076) accidentally killed: it ran
      # before publish and failed any rerun whose first attempt had already
      # pushed the branch, so the per-package skip never got to run.
      remote_branch="$(git ls-remote --heads origin "refs/heads/${release_branch_name}")"
      if [[ -n "${remote_branch}" ]]; then
        # Read-only probes only, ahead of the write-credential export; the
        # channel guard's code rides the workflow-pinned checkout.
        if [[ -z "${RELEASE_SHA:-}" ]]; then
          echo "::error::RELEASE_SHA is not set; refusing to resume an existing release branch without provenance."
          exit 1
        fi
        git fetch --no-tags origin "refs/heads/${release_branch_name}"
        release_commit="$(git rev-parse FETCH_HEAD)"
        # A completed release outranks every other refusal, including the
        # finalize CHANGELOG commit that advanced the branch after shipping.
        if release_state="$(gh release view "${RELEASE_TAG}" --json isDraft --jq '.isDraft' 2>&1)"; then
          if [[ "${release_state}" == "false" ]]; then
            echo "::notice::Release ${RELEASE_TAG} is already published; nothing to resume."
            echo "version_refusal=true" >> "${GITHUB_OUTPUT}"
            exit 1
          fi
        elif ! echo "${release_state}" | grep -qi 'not found'; then
          echo "::error::Cannot confirm GitHub Release ${RELEASE_TAG} state: ${release_state}"
          exit 1
        fi
        # Only accept the source itself (no bump needed) or a single-parent
        # bump commit on it; merges fail.
        if [[ "${release_commit}" != "${RELEASE_SHA}" ]] &&
          [[ "$(git rev-list --parents -n 1 "${release_commit}")" != "${release_commit} ${RELEASE_SHA}" ]]; then
          echo "::error::${release_branch_name} tip ${release_commit} is not the release source ${RELEASE_SHA} or its direct single-parent version commit. Refusing to resume."
          exit 1
        fi
        if [[ "$(git rev-parse 'HEAD^{tree}')" != "$(git rev-parse "${release_commit}^{tree}")" ]]; then
          echo "::error::${release_branch_name} already exists with different contents. Resume from that release commit instead."
          echo "version_refusal=true" >> "${GITHUB_OUTPUT}"
          exit 1
        fi
        # gh release create ignores --target for an existing tag, so a tag
        # on another commit would split npm and the Release across commits.
        remote_tag="$(git ls-remote origin "refs/tags/${RELEASE_TAG}" "refs/tags/${RELEASE_TAG}^{}")"
        if [[ -n "${remote_tag}" ]]; then
          # Prefer the peeled commit of an annotated tag; else the ref itself.
          tag_commit="$(printf '%s\n' "${remote_tag}" | awk '/\^\{\}$/{sha=$1} END{if(!sha) sha=$1; print sha}')"
          if [[ "${tag_commit}" != "${release_commit}" ]]; then
            echo "::error::Remote tag ${RELEASE_TAG} points at ${tag_commit}, not the release commit ${release_commit}. Refusing to resume."
            exit 1
          fi
        fi
        # Same exit-code contract as the pre-push guard below: only 2 retries.
        for attempt in 1 2 3; do
          channel_status=0
          node .release-workflow/scripts/assert-release-version.mjs --assert-channel-resumable --version="${RELEASE_VERSION}" --tag="${NPM_TAG}" || channel_status=$?
          if [[ "${channel_status}" -ne 2 ]]; then
            break
          fi
          if [[ "${attempt}" -lt 3 ]]; then
            echo "Resume channel probe failed (exit 2); retrying in $(( attempt * 15 ))s (attempt ${attempt} of 3)..."
            sleep $(( attempt * 15 ))
          fi
        done
        if [[ "${channel_status}" -eq 1 ]]; then
          echo "version_refusal=true" >> "${GITHUB_OUTPUT}"
          exit 1
        fi
        if [[ "${channel_status}" -ne 0 ]]; then
          exit "${channel_status}"
        fi
        # -C overwrites the restored handoff's stale same-name branch so the
        # rebuild below builds the adopted commit.
        git switch -C "${release_branch_name}" "${release_commit}"
        echo "reused_commit=true" >> "${GITHUB_OUTPUT}"
        echo "::notice::Reusing ${release_branch_name} at ${release_commit}; published npm versions will be skipped."
        exit 0
      fi
      # Keep the write credential unavailable until the push step needs it.
      export GH_TOKEN="${CI_BOT_PAT}"
      gh auth setup-git
      # Guard exit codes: 0 unreleased, 2 probe failure (the only retryable
      # one), 3 already shipped, 4 malformed version. Anything but 2 breaks
      # out on the first attempt so a decisive refusal is not logged three
      # times as a connectivity problem.
      for attempt in 1 2 3; do
        guard_status=0
        node .release-workflow/scripts/assert-release-version.mjs --assert-unreleased="${RELEASE_VERSION}" || guard_status=$?
        if [[ "${guard_status}" -ne 2 ]]; then
          break
        fi
        if [[ "${attempt}" -lt 3 ]]; then
          echo "Push-time guard probe failed (exit 2); retrying in $(( attempt * 15 ))s (attempt ${attempt} of 3)..."
          sleep $(( attempt * 15 ))
        fi
      done
      if [[ "${guard_status}" -eq 3 ]]; then
        echo "version_refusal=true" >> "${GITHUB_OUTPUT}"
        exit 1
      fi
      if [[ "${guard_status}" -ne 0 ]]; then
        exit "${guard_status}"
      fi
      echo "Pushing release branch to remote..."
      # Best-effort mitigation for transient GitHub pre-receive workflow-check
      # timeouts on a version-only release commit (`! [remote rejected]` with
      # "Unable to determine if workflow can be created or updated due to
      # timeout; `workflows` scope may be required.", seen in runs 46111541566
      # and 46663399850). Four attempts with 60s / 180s / 360s backoff give a
      # 10-minute bounded window (well under publish's 90-minute timeout);
      # multi-hour outages still fail closed with git's original exit code.
      # Retry only that exact timeout signature (never permission refusals or
      # non-fast-forward rejections). Because `RELEASE_TAG` is created in a
      # later step and `--force` is never used, a retry cannot overwrite a
      # branch or break the resume path above.
      push_log="$(mktemp)"
      trap 'rm -f "${push_log:-}"' EXIT
      push_delays=(0 60 180 360)
      for attempt in 1 2 3 4; do
        : > "${push_log}"
        push_status=0
        git push --set-upstream origin "${release_branch_name}" --follow-tags 2>&1 | tee "${push_log}" >&2 || {
          pipe_statuses=("${PIPESTATUS[@]}")
          push_status="${pipe_statuses[0]}"
          if [[ "${pipe_statuses[1]:-0}" -ne 0 ]]; then
            echo "::warning::push log capture failed; continuing on git's exit status (${push_status})"
          fi
        }
        push_output="$(cat "${push_log}")"
        if [[ "${push_status}" -eq 0 ]]; then
          break
        fi
        if [[ "${push_output}" != *"remote rejected"* ]] ||
          [[ "${push_output}" != *"Unable to determine if workflow can be created or updated due to timeout"* ]]; then
          break
        fi
        if [[ "${attempt}" -lt 4 ]]; then
          retry_delay="${push_delays[${attempt}]}"
          echo "::warning::Release branch push rejected by GitHub workflow-check timeout (attempt ${attempt} of 4); retrying in ${retry_delay}s..."
          sleep "${retry_delay}"
        fi
      done
      rm -f "${push_log}"
      if [[ "${push_status}" -ne 0 ]]; then
        exit "${push_status}"
      fi
    else
      echo "Dry run enabled. Skipping push."
    fi
    ;;

  build-package)
    npm run build
    npm run bundle
    test -f dist/review-sources.sha256 || {
      echo "::error::review source stamp missing — see the copy_bundle_assets warning above"
      exit 1
    }
    npm run prepare:package
    # Last check before the publish step: the tarball the registry will serve
    # must carry the exec bit on every spawned vendored binary (#12668). The gate
    # rides the workflow-pinned checkout, not the selected release ref, which may
    # predate it; `dist` still resolves against the release ref's package, and
    # QWEN_RELEASE_ROOT takes the required-tool declaration from that selected
    # ref instead of from the newer workflow scripts.
    QWEN_RELEASE_ROOT="$PWD" node .release-workflow/scripts/check-release-tarball-exec-bits.mjs dist
    ;;

  apply-macos-helpers)
    QWEN_RELEASE_ROOT="$PWD" node "$(dirname "$0")/../../scripts/macos-native-helpers.mjs" apply \
      --signed-dir "${QWEN_MACOS_HELPERS_DIR:?}" \
      --vendor-dir 'packages/core/vendor'
    ;;

  build-archives)
    preview_args=""
    if [[ "${OPENTUI_PREVIEW_RELEASE_ENABLED}" == "true" ]]; then
      preview_args="--include-opentui-preview"
    fi
    npm run package:standalone:release -- --version "${RELEASE_VERSION}" --out-dir dist/standalone ${preview_args}
    ;;

  publish-packages)
    if [[ "${QWEN_REQUIRE_MACOS_NATIVE_SIGNING:-}" == "1" ]]; then
      QWEN_RELEASE_ROOT="$PWD" node "$(dirname "$0")/../../scripts/check-release-tarball-exec-bits.mjs" dist
    fi
    native_ids="$(node "$(dirname "$0")/../../scripts/release-packages.mjs" --native-ids dist/package.json --verify-dir dist-native)"
    package_names="$(node "$(dirname "$0")/../../scripts/release-packages.mjs")"
    publish_args=(--access public "--tag=${NPM_TAG}" --no-git-checks --provenance)
    while IFS= read -r name; do
      publish_args+=("--filter=${name}")
    done <<< "${package_names}"
    if [[ "${IS_DRY_RUN}" == "true" ]]; then
      # Exercise packing and lifecycle checks even for an existing version.
      publish_args+=(--dry-run --force)
    fi
    corepack pnpm -r publish "${publish_args[@]}"
    if [[ -n "${native_ids}" ]]; then
      while IFS= read -r native_id; do
        [[ -n "${native_id}" ]] || continue
        publish_package "dist-native/${native_id}"
      done <<< "${native_ids}"
    fi
    publish_package 'dist'
    ;;

  verify-archives)
    preview_args=""
    if [[ "${OPENTUI_PREVIEW_RELEASE_ENABLED}" == "true" ]]; then
      preview_args="--include-opentui-preview"
    fi
    npm run verify:installation-release -- --dir dist/standalone ${preview_args}
    if [[ "${QWEN_REQUIRE_MACOS_NATIVE_SIGNING:-}" == "1" ]]; then
      QWEN_RELEASE_ROOT="$PWD" node "$(dirname "$0")/../../scripts/macos-native-helpers.mjs" verify-standalone \
        --dir 'dist/standalone' \
        --signed-dir "${QWEN_MACOS_HELPERS_DIR:?}"
    fi
    ;;

  label-release-prs)
    gh label create 'skip-changelog-auto' --repo "${GITHUB_REPOSITORY}" --color 'ededed' --description 'Automatically exclude internal CI changes from release notes' --force
    commits="$(git rev-list "${PREVIOUS_RELEASE_TAG}..HEAD")" || {
      echo "::error::Cannot enumerate commits since ${PREVIOUS_RELEASE_TAG}; skipping auto-labeling."
      exit 1
    }
    concurrency="${LABEL_RELEASE_PRS_CONCURRENCY:-8}"
    [[ "${concurrency}" =~ ^[1-9][0-9]*$ ]] || concurrency=8
    pr_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/release-prs.XXXXXX")"
    trap 'rm -rf -- "${pr_dir}"' EXIT
    idx=0
    active=0
    while IFS= read -r commit; do
      [[ -z "${commit}" ]] && continue
      idx=$((idx + 1))
      out_file="${pr_dir}/${idx}.json"
      (
        gh api "repos/${GITHUB_REPOSITORY}/commits/${commit}/pulls" \
          --jq '.[] | select(.merged_at != null) | {number, title, labels}' \
          > "${out_file}" \
          || {
            rm -f "${out_file}"
            echo "::warning::Failed to fetch PRs for commit ${commit}; skipping." >&2
          }
      ) &
      active=$((active + 1))
      if (( active >= concurrency )); then
        if wait -n 2>/dev/null; then
          active=$((active - 1))
        else
          wait || true
          active=0
        fi
      fi
    done <<< "${commits}"
    wait
    shopt -s nullglob
    pr_files=("${pr_dir}"/*.json)
    shopt -u nullglob
    if (( ${#pr_files[@]} > 0 )); then
      cat "${pr_files[@]}"
    fi | jq -s 'unique_by(.number)' | \
      node .release-workflow/.github/scripts/classify-release-notes.mjs
    ;;

  stage-github-release-draft)
    if gh release view "${RELEASE_TAG}" --json isDraft --jq '.isDraft' 2>/dev/null | grep -qx 'false'; then
      echo "::notice::Release ${RELEASE_TAG} already published; skipping draft staging."
      {
        echo "draft_release_id="
        echo "draft_manifest_sha256="
      } >> "${GITHUB_OUTPUT:?}"
      exit 0
    fi

    if [[ ! "${RELEASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
      echo "::error::Valid 40-character RELEASE_SHA is required to track draft ownership."
      exit 1
    fi
    ownership_marker="$(draft_release_ownership_marker "${RELEASE_BRANCH:?}" "${RELEASE_SHA}")"

    # Only delete stale drafts that are explicitly owned by this workflow,
    # target branch, and source commit. Preserve unknown/maintainer drafts and
    # fail closed so human-authored notes or attachments are never lost.
    existing_drafts="$(
      gh api "repos/${GITHUB_REPOSITORY}/releases?per_page=100" \
      | jq -c --arg tag "${RELEASE_TAG}" '[.[] | select(.draft == true and .tag_name == $tag)]'
    )"
    unowned_drafts="$(
      jq -c \
        --arg branch "${RELEASE_BRANCH}" \
        --arg marker "${ownership_marker}" \
        '[.[] | select(.target_commitish != $branch or ((.body // "") | contains($marker) | not))]' \
        <<< "${existing_drafts}"
    )"
    if [[ "$(jq -r 'length' <<< "${unowned_drafts}")" != "0" ]]; then
      unowned_summary="$(
        jq -r '[.[] | "id=\(.id) target=\(.target_commitish // "<none>") url=\(.html_url // "<none>")"] | join(", ")' \
          <<< "${unowned_drafts}"
      )"
      echo "::error::Found existing draft GitHub Release(s) for ${RELEASE_TAG} not owned by this release run (${RELEASE_BRANCH} @ ${RELEASE_SHA}); preserving them instead of deleting. Confirm or remove manually before retrying: ${unowned_summary}"
      exit 1
    fi
    gh_scripts_dir="$(dirname "$0")"
    expected_runtime_version=""
    expected_runtime_sha256=""
    if [[ "${HAS_MANAGED_RUNTIME:-false}" == "true" ]]; then
      expected_runtime_version="${RELEASE_VERSION:?}"
      runtime_sha_file="${MANAGED_RUNTIME_DIR:?}/qwen-managed-agent-server-${RELEASE_VERSION}.jar.sha256"
      if [[ ! -s "${runtime_sha_file}" ]]; then
        echo "::error::Missing Managed runtime checksum file for pin check: ${runtime_sha_file}"
        exit 1
      fi
      expected_runtime_sha256="$(awk '{print $1}' "${runtime_sha_file}")"
      if [[ ! "${expected_runtime_sha256}" =~ ^[a-f0-9]{64}$ ]]; then
        echo "::error::Invalid Managed runtime checksum file for pin check: ${runtime_sha_file}"
        exit 1
      fi
      if [[ -n "${MANAGED_RUNTIME_SHA256:-}" && "${MANAGED_RUNTIME_SHA256}" != "${expected_runtime_sha256}" ]]; then
        echo "::error::MANAGED_RUNTIME_SHA256 (${MANAGED_RUNTIME_SHA256}) does not match staged checksum file (${expected_runtime_sha256})."
        exit 1
      fi
    elif [[ -n "${REUSE_RUNTIME_VERSION:-}" ]]; then
      expected_runtime_version="${REUSE_RUNTIME_VERSION}"
      expected_runtime_sha256="${MANAGED_RUNTIME_SHA256:-${REUSE_RUNTIME_SHA256:-}}"
      if [[ ! "${expected_runtime_sha256}" =~ ^[a-f0-9]{64}$ ]]; then
        echo "::error::MANAGED_RUNTIME_SHA256 is required (64 lowercase hex characters) when staging a reused Managed runtime release."
        exit 1
      fi
    fi

    if [[ -n "${RELEASE_VERSION:-}" ]]; then
      check_draft_pin_args=(
        check-draft-pin
        --release-tag "${RELEASE_TAG}"
        --release-version "${RELEASE_VERSION}"
      )
      if [[ -n "${expected_runtime_version}" ]]; then
        check_draft_pin_args+=(
          --expected-runtime-version "${expected_runtime_version}"
          --expected-server-sha256 "${expected_runtime_sha256}"
        )
      fi
      node "${gh_scripts_dir}/managed-runtime-manifest.mjs" \
        "${check_draft_pin_args[@]}" <<< "${existing_drafts}"
    fi
    stale_draft_ids="$(jq -r '.[].id' <<< "${existing_drafts}")"
    while IFS= read -r stale_id; do
      [[ -n "${stale_id}" ]] || continue
      echo "::notice::Deleting stale workflow-owned draft release ${stale_id} for ${RELEASE_TAG} (${RELEASE_BRANCH} @ ${RELEASE_SHA}) before re-staging."
      gh api --method DELETE "repos/${GITHUB_REPOSITORY}/releases/${stale_id}"
    done <<< "${stale_draft_ids}"

    prerelease_flag=""
    if [[ "${IS_NIGHTLY}" == "true" || "${IS_PREVIEW}" == "true" ]]; then
      prerelease_flag="--prerelease"
    fi
    notes_args=()
    # Stable release branches are not descendants of the previous release tag.
    if [[ -n "${PREVIOUS_RELEASE_TAG}" ]]; then
      notes_args+=(-f "previous_tag_name=${PREVIOUS_RELEASE_TAG}")
    fi
    notes_file="${RUNNER_TEMP}/release-notes.md"
    generate_notes() {
      gh api --method POST "repos/${GITHUB_REPOSITORY}/releases/generate-notes" \
        -f "tag_name=${RELEASE_TAG}" \
        -f "target_commitish=${RELEASE_BRANCH}" \
        "$@" \
        --jq '.body'
    }
    if ! generate_notes "${notes_args[@]}" > "${notes_file}"; then
      echo "::warning::Could not generate notes anchored at ${PREVIOUS_RELEASE_TAG:-<none>}; retrying without an anchor"
      generate_notes > "${notes_file}" || : > "${notes_file}"
    fi
    node .release-workflow/.github/scripts/cap-release-notes.mjs \
      --file "${notes_file}" \
      --tag "${RELEASE_TAG}" \
      --previous-tag "${PREVIOUS_RELEASE_TAG}" \
      --repo "${GITHUB_REPOSITORY}" \
      --server-url "${GITHUB_SERVER_URL}"
    printf '\n%s\n' "${ownership_marker}" >> "${notes_file}"
    runtime_pin_marker=""
    if [[ -n "${expected_runtime_version}" && -f packages/serve/src/managed-runtime-manifest.json ]]; then
      input_key="${MANAGED_RUNTIME_INPUT_KEY:-}"
      if [[ ! "${input_key}" =~ ^[a-f0-9]{64}$ ]]; then
        echo "::error::MANAGED_RUNTIME_INPUT_KEY is required (64 lowercase hex characters) when pinning a Managed runtime manifest."
        exit 1
      fi
      runtime_pin_marker="$(
        node "${gh_scripts_dir}/managed-runtime-manifest.mjs" pin-marker \
          --version "${expected_runtime_version}" \
          --input-key "${input_key}" \
          --jar-sha256 "${expected_runtime_sha256}"
      )"
      printf '%s\n' "${runtime_pin_marker}" >> "${notes_file}"
    fi

    collect_release_assets \
      "${HAS_MANAGED_RUNTIME:-false}" \
      "${MANAGED_RUNTIME_DIR:-}" \
      "${RELEASE_VERSION:-}"

    # shellcheck disable=SC2086 # prerelease_flag is empty or the single --prerelease flag
    gh release create "${RELEASE_TAG}" \
      "${RELEASE_ASSETS[@]}" \
      --draft \
      --target "${RELEASE_BRANCH}" \
      --title "Release ${RELEASE_TAG}" \
      --notes-file "${notes_file}" \
      ${prerelease_flag}

    staged_drafts="$(
      gh api "repos/${GITHUB_REPOSITORY}/releases?per_page=100" \
      | jq -c --arg tag "${RELEASE_TAG}" '[.[] | select(.draft == true and .tag_name == $tag)]'
    )"
    if [[ "$(jq -r 'length' <<< "${staged_drafts}")" != "1" ]]; then
      echo "::error::Expected exactly one draft GitHub Release for ${RELEASE_TAG} after staging."
      exit 1
    fi
    staged_draft="$(jq -c '.[0]' <<< "${staged_drafts}")"
    draft_release_id="$(jq -r '.id // ""' <<< "${staged_draft}")"
    if [[ ! "${draft_release_id}" =~ ^[0-9]+$ ]]; then
      echo "::error::Staged draft release for ${RELEASE_TAG} has invalid id '${draft_release_id}'."
      exit 1
    fi
    if ! jq -e \
      --arg branch "${RELEASE_BRANCH}" \
      --arg marker "${ownership_marker}" \
      '.target_commitish == $branch and ((.body // "") | contains($marker))' \
      <<< "${staged_draft}" >/dev/null; then
      echo "::error::Staged draft release ${draft_release_id} for ${RELEASE_TAG} failed target/ownership verification."
      exit 1
    fi
    if [[ -n "${runtime_pin_marker}" ]] && ! jq -e \
      --arg marker "${runtime_pin_marker}" \
      '((.body // "") | contains($marker))' \
      <<< "${staged_draft}" >/dev/null; then
      echo "::error::Staged draft release ${draft_release_id} for ${RELEASE_TAG} is missing the Managed runtime pin marker."
      exit 1
    fi

    manifest_file="${RUNNER_TEMP:?}/draft-release-manifest.json"
    verify_draft_release_assets \
      "${staged_draft}" \
      "${manifest_file}" \
      "" \
      "${RELEASE_ASSETS[@]}"
    draft_manifest_sha256="$(compute_sha256_file "${manifest_file}")"

    {
      echo "draft_release_id=${draft_release_id}"
      echo "draft_manifest_sha256=${draft_manifest_sha256}"
    } >> "${GITHUB_OUTPUT:?}"
    ;;

  create-github-release)
    if gh release view "${RELEASE_TAG}" --json isDraft --jq '.isDraft' 2>/dev/null | grep -qx 'false'; then
      echo "::notice::Release ${RELEASE_TAG} already published; skipping creation."
      exit 0
    fi
    if [[ ! "${DRAFT_RELEASE_ID:-}" =~ ^[0-9]+$ ]]; then
      echo "::error::Missing or invalid DRAFT_RELEASE_ID for ${RELEASE_TAG}; stage-github-release-draft must succeed before publishing."
      exit 1
    fi
    if [[ ! "${RELEASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
      echo "::error::Valid 40-character RELEASE_SHA is required before publishing draft ${DRAFT_RELEASE_ID}."
      exit 1
    fi
    if [[ ! "${DRAFT_MANIFEST_SHA256:-}" =~ ^[a-f0-9]{64}$ ]]; then
      echo "::error::Missing or invalid DRAFT_MANIFEST_SHA256 for ${RELEASE_TAG}; refusing to publish unverified draft."
      exit 1
    fi
    manifest_file="${RUNNER_TEMP:?}/draft-release-manifest.json"
    if [[ ! -s "${manifest_file}" ]]; then
      echo "::error::Staged draft asset manifest missing at ${manifest_file}; refusing to publish."
      exit 1
    fi
    actual_manifest_sha256="$(compute_sha256_file "${manifest_file}")"
    if [[ "${actual_manifest_sha256}" != "${DRAFT_MANIFEST_SHA256}" ]]; then
      echo "::error::Staged draft asset manifest SHA-256 mismatch: expected ${DRAFT_MANIFEST_SHA256}, got ${actual_manifest_sha256}."
      exit 1
    fi

    ownership_marker="$(draft_release_ownership_marker "${RELEASE_BRANCH:?}" "${RELEASE_SHA}")"
    draft_json="$(gh api "repos/${GITHUB_REPOSITORY}/releases/${DRAFT_RELEASE_ID}")"
    if ! jq -e \
      --arg tag "${RELEASE_TAG}" \
      --arg branch "${RELEASE_BRANCH}" \
      --arg marker "${ownership_marker}" \
      '.draft == true and .tag_name == $tag and .target_commitish == $branch and ((.body // "") | contains($marker))' \
      <<< "${draft_json}" >/dev/null; then
      echo "::error::Release ${DRAFT_RELEASE_ID} is not a matching workflow-owned draft for ${RELEASE_TAG} (${RELEASE_BRANCH} @ ${RELEASE_SHA}); refusing to publish."
      exit 1
    fi
    gh_scripts_dir="$(dirname "$0")"
    expected_publish_runtime_version=""
    if [[ "${HAS_MANAGED_RUNTIME:-false}" == "true" ]]; then
      expected_publish_runtime_version="${RELEASE_VERSION:?}"
    elif [[ -n "${REUSE_RUNTIME_VERSION:-}" ]]; then
      expected_publish_runtime_version="${REUSE_RUNTIME_VERSION}"
    fi
    if [[ -n "${expected_publish_runtime_version}" && -f packages/serve/src/managed-runtime-manifest.json ]]; then
      input_key="${MANAGED_RUNTIME_INPUT_KEY:-}"
      runtime_sha256="${MANAGED_RUNTIME_SHA256:-${REUSE_RUNTIME_SHA256:-}}"
      if [[ ! "${input_key}" =~ ^[a-f0-9]{64}$ || ! "${runtime_sha256}" =~ ^[a-f0-9]{64}$ ]]; then
        echo "::error::MANAGED_RUNTIME_INPUT_KEY and MANAGED_RUNTIME_SHA256 are required to verify the Managed runtime pin marker before publishing."
        exit 1
      fi
      runtime_marker="$(
        node "${gh_scripts_dir}/managed-runtime-manifest.mjs" pin-marker \
          --version "${expected_publish_runtime_version}" \
          --input-key "${input_key}" \
          --jar-sha256 "${runtime_sha256}"
      )"
      if ! jq -e --arg marker "${runtime_marker}" '((.body // "") | contains($marker))' <<< "${draft_json}" >/dev/null; then
        echo "::error::Draft release ${DRAFT_RELEASE_ID} is missing the Managed runtime pin marker matching ${expected_publish_runtime_version} / ${runtime_sha256}; refusing to publish."
        exit 1
      fi
    fi

    collect_release_assets \
      "${HAS_MANAGED_RUNTIME:-false}" \
      "${MANAGED_RUNTIME_DIR:-}" \
      "${RELEASE_VERSION:-}"

    fresh_manifest_file="$(mktemp "${RUNNER_TEMP}/draft-release-manifest-verify.XXXXXX")"
    trap 'rm -f "${fresh_manifest_file}"' EXIT
    verify_draft_release_assets \
      "${draft_json}" \
      "${fresh_manifest_file}" \
      "${manifest_file}" \
      "${RELEASE_ASSETS[@]}"
    rm -f "${fresh_manifest_file}"
    trap - EXIT

    published_url="$(
      gh api --method PATCH "repos/${GITHUB_REPOSITORY}/releases/${DRAFT_RELEASE_ID}" \
        -F draft=false \
        --jq '.html_url // ""'
    )"
    echo "Published GitHub Release ${RELEASE_TAG}: ${published_url}"
    ;;

  verify-managed-runtime-channels)
    scripts_dir="$(dirname "$0")/../../scripts"
    gh_scripts_dir="$(dirname "$0")"
    bucket="${ALIYUN_OSS_BUCKET:-qwen-code-assets}"
    oss_public_base="https://${bucket}.oss-cn-hangzhou.aliyuncs.com"
    github_public_base="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/releases/download"
    wait_seconds="${VERIFY_WAIT_SECONDS:-180}"

    if [[ -n "${REUSE_RUNTIME_VERSION:-}" ]]; then
      node "${gh_scripts_dir}/managed-runtime-manifest.mjs" \
        verify-reused-channels \
        --runtime-version "${REUSE_RUNTIME_VERSION}" \
        --server-sha256 "${REUSE_RUNTIME_SHA256:?}" \
        --expected-size "${REUSE_RUNTIME_SIZE:?}" \
        --repo "${GITHUB_REPOSITORY:?}" \
        --oss-bucket "${bucket}" \
        --verify-oss "${VERIFY_OSS_CHANNEL:-false}" \
        --github-server-url "${GITHUB_SERVER_URL:-https://github.com}" \
        --stream-jar "${STREAM_JAR:-true}" \
        --wait-seconds "${wait_seconds}"
    else
      runtime_base="qwen-managed-agent-server-${RELEASE_VERSION}.jar"

      for asset in "${runtime_base}" "${runtime_base}.sha256"; do
        local_file="${MANAGED_RUNTIME_DIR:?}/${asset}"
        if [[ ! -f "${local_file}" ]]; then
          echo "::error::Local Managed runtime asset missing for channel verification: ${local_file}"
          exit 1
        fi
        node "${scripts_dir}/managed-runtime-release.js" \
          --check-url "${github_public_base}/${RELEASE_TAG}/${asset}" \
          --file "${local_file}" \
          --wait-seconds "${wait_seconds}"
        if [[ "${VERIFY_OSS_CHANNEL:-false}" == "true" ]]; then
          node "${scripts_dir}/managed-runtime-release.js" \
            --check-url "${oss_public_base}/releases/qwen-code/${RELEASE_TAG}/${asset}" \
            --file "${local_file}" \
            --wait-seconds "${wait_seconds}"
        fi
      done
    fi
    ;;

  dispatch-update)
    gh api "repos/${GITHUB_REPOSITORY}/dispatches" \
      --method POST \
      -f 'event_type=npm-published' \
      -f "client_payload[version]=${RELEASE_VERSION}" || {
        echo "::error::npm-published dispatch failed; run the 'Update ECS Runner Qwen' workflow manually."
        exit 1
      }
    ;;

  notify-failure)
    failed_jobs="$(
      for job in \
        "prepare:${PREPARE_RESULT}" \
        "quality:${QUALITY_RESULT}" \
        "integration_none:${INTEGRATION_NONE_RESULT}" \
        "integration_docker:${INTEGRATION_DOCKER_RESULT}" \
        "audio_capture_prebuilds:${AUDIO_PREBUILDS_RESULT}" \
        "macos_native_helpers:${MACOS_NATIVE_HELPERS_RESULT}" \
        "build_managed_runtime:${BUILD_MANAGED_RUNTIME_RESULT}" \
        "publish:${PUBLISH_RESULT}"; do
        name="${job%%:*}"
        result="${job#*:}"
        if [[ "${result}" == "failure" ]]; then
          printf -- '- %s\n' "${name}"
        fi
      done
    )"
    if [[ -z "${failed_jobs}" ]]; then
      failed_jobs='- unknown'
    fi

    body_file="$(mktemp)"
    cat > "${body_file}" <<BODY
The release workflow failed.

Release tag: ${RELEASE_TAG}
Run: ${DETAILS_URL}

Failed job(s):
${failed_jobs}
BODY

    # `in:title` is a fuzzy full-text search, so the jq filter re-checks the
    # title exactly: without the trailing " on " a v0.18.1 failure would reuse
    # an open v0.18.10 issue. The bot-authored issue is preferred because the
    # `// .[0]` fallback would otherwise hand a human's same-titled issue to
    # the autofix dispatch below.
    # Without a tag, only another attempt of the same run may reuse the issue.
    existing_issue="$(
      gh issue list --repo "${GH_REPO}" \
        --state open \
        --search "\"Release Failed for ${RELEASE_TAG}\" in:title" \
        --limit 30 \
        --json number,url,labels,author,title,body \
      | jq -c --arg tag "${RELEASE_TAG}" --arg run "${DETAILS_URL}" '
        [ .[] | select(.title | startswith("Release Failed for " + $tag + " on "))
          | select($tag != "N/A" or ((.body // "") | split("\n") | any(endswith("Run: " + $run)))) ]
        | (map(select(.author.login == "app/github-actions"))[0] // .[0]) // empty'
    )"
    gh label create "${AUTOFIX_APPROVED_LABEL}" --repo "${GH_REPO}" \
      --description 'Maintainer explicitly approved this issue for autonomous autofix' \
      --color '0e8a16' 2>/dev/null || true
    if [[ -n "${existing_issue}" ]]; then
      issue_number="$(jq -r '.number' <<< "${existing_issue}")"
      issue_url="$(jq -r '.url' <<< "${existing_issue}")"
      issue_author="$(jq -r '.author.login // ""' <<< "${existing_issue}")"
      # Only a workflow-owned issue may be reused: commenting on and
      # labelling a human's issue would attach autofix to someone else's
      # report.
      if [[ "${issue_author}" != "app/github-actions" ]]; then
        echo "::warning::Existing ${issue_url} was opened by ${issue_author:-unknown}; creating a workflow-owned issue instead."
        existing_issue=''
      elif jq -e \
        '(.labels // []) | map(.name) | any(. == "autofix/skip" or . == "autofix/in-progress")' \
        <<< "${existing_issue}" >/dev/null; then
        echo "::warning::Release failed but existing ${issue_url} has an autofix exclusion label; no autofix dispatched."
        gh issue comment "${issue_number}" --repo "${GH_REPO}" --body-file "${body_file}"
        echo "issue_url=${issue_url}" >> "${GITHUB_OUTPUT:?}"
        exit 0
      else
        gh issue comment "${issue_number}" --repo "${GH_REPO}" --body-file "${body_file}" \
          || echo "::warning::Failed to comment on existing issue #${issue_number}; proceeding with dispatch."
        still_eligible="$(gh issue list --repo "${GH_REPO}" --state open \
          --search "\"Release Failed for ${RELEASE_TAG}\" in:title no:assignee -linked:pr -label:status/need-information -label:status/need-retesting" \
          --json number --jq "any(.[]; .number == ${issue_number})" || echo 'false')"
        # Re-query after commenting: a maintainer who has assigned the issue,
        # linked a PR, or flagged it need-information/need-retesting has taken
        # it over, and autofix must not dispatch onto it. Inverting this test
        # is the failure mode to guard against.
        if [[ "${still_eligible}" != "true" ]]; then
          echo "::warning::Reused ${issue_url} looks maintainer-owned (assignee / linked PR / need-information / need-retesting); skipping autofix dispatch."
          exit 0
        fi
        # Safe to auto-apply approval: release-failure issue content is
        # fully CI-generated, not user-controlled issue text.
        gh issue edit "${issue_number}" --repo "${GH_REPO}" \
          --add-label "${BUG_LABEL},${READY_FOR_AGENT_LABEL},${AUTOFIX_APPROVED_LABEL}" \
          || echo "::warning::Failed to ensure ${BUG_LABEL}/${READY_FOR_AGENT_LABEL}/${AUTOFIX_APPROVED_LABEL} on issue #${issue_number}."
      fi
    fi

    if [[ -z "${existing_issue}" ]]; then
      # Safe to auto-apply approval: release-failure issue content is
      # fully CI-generated, not user-controlled issue text.
      issue_url="$(gh issue create --repo "${GH_REPO}" \
        --title "Release Failed for ${RELEASE_TAG} on $(date -u +'%Y-%m-%d')" \
        --body-file "${body_file}" \
        --label "${BUG_LABEL}" \
        --label "${READY_FOR_AGENT_LABEL}" \
        --label "${AUTOFIX_APPROVED_LABEL}")"
      issue_number="${issue_url##*/}"
    fi

    echo "issue_url=${issue_url}" >> "${GITHUB_OUTPUT:?}"
    echo "Using ${issue_url}; dispatching autofix."
    if ! gh workflow run qwen-autofix.yml --repo "${GH_REPO}" --ref main \
      -f phase=issue \
      -f issue_number="${issue_number}" \
      -f dry_run=false; then
      echo "::warning::Autofix dispatch failed; scheduled autofix can still pick up issue #${issue_number}."
      exit 1
    fi
    ;;

  reconcile-failure)
    # Reached from a success-gated sibling job because notify-failure itself is
    # skipped once a later attempt passes, leaving the issue it filed open for
    # good (#15705). Bot authorship is a hard requirement: a human may have
    # filed the same title to track the flakiness, and closing their issue
    # would discard that follow-up.
    #
    # Shared with the VSCode companion and Chrome extension release workflows
    # (#15840), which file their own issues: they pass FAILURE_TITLE_PREFIX and
    # RELEASE_VERSION because their titles and version outputs differ from
    # release.yml's.
    release_version="${RELEASE_VERSION:-${RELEASE_TAG:-unknown}}"
    title_prefix="${FAILURE_TITLE_PREFIX:-Release Failed for }"
    repo_owner="${GH_REPO%/*}"
    repo_name="${GH_REPO#*/}"
    # Timeline cross-references, not `closedByPullRequestsReferences`: the
    # latter only sees closing-keyword links, so an open PR citing the issue
    # as `Refs #<n>` — the shape #19475 was filed for — stays invisible.
    linked_pr_query='query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { timelineItems(last: 100, itemTypes: [CROSS_REFERENCED_EVENT]) { pageInfo { hasPreviousPage } nodes { __typename ... on CrossReferencedEvent { source { __typename ... on PullRequest { number state url } } } } } } } }'
    existing_issues="$(
      gh issue list --repo "${GH_REPO}" \
        --state open \
        --search "\"${title_prefix}${release_version}\" in:title" \
        --limit 30 \
        --json number,url,labels,author,title \
      | jq -c --arg prefix "${title_prefix}" --arg version "${release_version}" \
        '[ .[] | select(.title | startswith($prefix + $version + " on ")) | select(.author.login == "app/github-actions") ]'
    )"
    if [[ "${existing_issues}" == '[]' ]]; then
      echo "No workflow-owned release-failure issue is open for ${release_version}; nothing to reconcile."
      exit 0
    fi
    while IFS= read -r existing_issue; do
      [[ -z "${existing_issue}" ]] && continue
      issue_number="$(jq -r '.number' <<< "${existing_issue}")"
      issue_url="$(jq -r '.url' <<< "${existing_issue}")"
      # `status/ready-for-agent` and `autofix/approved` are deliberately not
      # opt-outs: notify-failure files every release-failure issue carrying
      # both, so honoring either would leave the whole population open and
      # re-break #19475. Work actually under way carries `autofix/in-progress`.
      opt_out_labels="$(
        jq -r '(.labels // []) | map(.name) | map(select(. == "autofix/in-progress" or . == "status/need-information" or . == "status/need-retesting")) | unique | join(", ")' \
          <<< "${existing_issue}"
      )"
      if [[ -n "${opt_out_labels}" ]]; then
        echo "::notice::${issue_url} has opt-out label(s) (${opt_out_labels}); leaving it open."
        post_reconcile_skip_comment \
          "${issue_number}" \
          "${issue_url}" \
          "${release_version}" \
          "Leaving this issue open because it has opt-out label(s): ${opt_out_labels}."
        continue
      fi

      linked_pr_response=""
      linked_pr_lookup_error=""
      if ! linked_pr_response="$(
        gh api graphql \
          -f query="${linked_pr_query}" \
          -f owner="${repo_owner}" \
          -f name="${repo_name}" \
          -F number="${issue_number}"
      )"; then
        linked_pr_lookup_error="gh api graphql failed while checking linked pull requests"
      # Every filter below keys off source.__typename, so a source whose
      # discriminator is missing or unrecognized would read as "no open PR".
      elif ! jq -e '
        (.data.repository.issue.timelineItems) as $timeline
        | type == "object"
        and ((.errors // []) | length == 0)
        and ($timeline | type == "object")
        and ($timeline.pageInfo.hasPreviousPage | type == "boolean")
        and ($timeline.nodes | type == "array")
        and ($timeline.nodes | all(type == "object" and (.source | (type == "object") and (.__typename | IN("PullRequest", "Issue")))))
        and ([ $timeline.nodes[] | .source | select(.__typename == "PullRequest") ]
             | all((.state | IN("OPEN", "MERGED", "CLOSED")) and (.url | type == "string" and length > 0)))
      ' <<< "${linked_pr_response}" >/dev/null 2>&1; then
        linked_pr_lookup_error="GraphQL response for linked pull requests was incomplete or returned errors"
      fi

      if [[ -z "${linked_pr_lookup_error}" ]]; then
        open_linked_prs="$(
          jq -r '[.data.repository.issue.timelineItems.nodes[] | .source | select(.__typename == "PullRequest" and .state == "OPEN") | .url] | unique | join(", ")' \
            <<< "${linked_pr_response}"
        )"
        if [[ -n "${open_linked_prs}" ]]; then
          echo "::notice::${issue_url} has open linked pull request(s) (${open_linked_prs}); leaving it open."
          post_reconcile_skip_comment \
            "${issue_number}" \
            "${issue_url}" \
            "${release_version}" \
            "Leaving this issue open because it is linked to open pull request(s): ${open_linked_prs}."
          continue
        fi
        if jq -e '.data.repository.issue.timelineItems.pageInfo.hasPreviousPage == true' \
          <<< "${linked_pr_response}" >/dev/null; then
          linked_pr_lookup_error="linked pull request list was truncated (hasPreviousPage=true)"
        fi
      fi

      if [[ -n "${linked_pr_lookup_error}" ]]; then
        echo "::warning::Could not verify linked pull requests for ${issue_url} (${linked_pr_lookup_error}); leaving it open."
        post_reconcile_skip_comment \
          "${issue_number}" \
          "${issue_url}" \
          "${release_version}" \
          "Leaving this issue open because linked pull request status could not be verified (${linked_pr_lookup_error})."
        continue
      fi

      body_file="$(mktemp)"
      cat > "${body_file}" <<BODY
The release completed successfully on a later attempt of this run, so the failure this issue reported is no longer current.

Release tag: ${release_version}
Run: ${DETAILS_URL} (attempt ${RUN_ATTEMPT:-unknown})

Closing as not planned. Reopen if the ${release_version} artifacts later prove incomplete.
BODY
      gh issue comment "${issue_number}" --repo "${GH_REPO}" --body-file "${body_file}" || {
        echo "::warning::Failed to comment on ${issue_url}; closing regardless."
      }
      rm -f "${body_file}"
      # Removed one at a time: `gh issue edit --remove-label` fails the whole call
      # when any label is absent, and an absent label must not block the close.
      for label in 'status/ready-for-agent' 'autofix/approved' 'autofix/in-progress'; do
        gh issue edit "${issue_number}" --repo "${GH_REPO}" --remove-label "${label}" || true
      done
      gh issue close "${issue_number}" --repo "${GH_REPO}" --reason 'not planned' || {
        echo "::warning::Failed to close ${issue_url}; continuing with the remaining matches."
      }
    done < <(jq -c '.[]' <<< "${existing_issues}")
    ;;

  publish-export-renderer)
    tmp_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/ossutil-export-renderer.XXXXXX")"
    ossutil_config="${tmp_dir}/.ossutilconfig"
    trap 'rm -rf -- "${tmp_dir}"' EXIT

    setup_pinned_ossutil "${tmp_dir}" "${ossutil_config}"

    node "$(dirname "$0")/../../scripts/publish-export-renderer-oss.js" \
      --bucket 'qwen-code-assets' \
      --config "${ossutil_config}"
    ;;

  check-managed-agent-gate)
    if [[ "${IS_DRY_RUN:-false}" == "true" ]]; then
      echo "::notice::Dry run enabled; skipping Managed Agent gate pre-check."
      exit 0
    fi
    if [[ "${FORCE_SKIP_TESTS:-false}" == "true" ]]; then
      echo "::warning::Skipping Managed Agent gate pre-check because force_skip_tests=true; build_managed_runtime still runs packaging and surface verification."
      exit 0
    fi

    release_sha="${RELEASE_SHA:?RELEASE_SHA is required}"
    release_ref="${RELEASE_REF:-main}"
    is_main_ref="false"
    if [[ "${release_ref}" == "main" || "${release_ref}" == "refs/heads/main" ]]; then
      is_main_ref="true"
    else
      # Determine main-branch membership from git ancestry rather than the ref
      # spelling alone so a main commit referenced by full 40-char SHA or tag
      # cannot fail open through the non-main exemption when no gate run exists.
      main_compare_json="$(query_github_api_json "repos/${GITHUB_REPOSITORY}/compare/main...${release_sha}" 'type == "object" and (.status | type == "string")')"
      main_compare_status="$(jq -r '.status' <<< "${main_compare_json}")"
      case "${main_compare_status}" in
        identical | behind)
          is_main_ref="true"
          ;;
        ahead | diverged)
          ;;
        *)
          echo "::error::Unexpected compare status '${main_compare_status}' for main...${release_sha}; cannot classify main-branch membership."
          exit 1
          ;;
      esac
    fi

    sha_runs_json="$(query_managed_agent_gate_runs "repos/${GITHUB_REPOSITORY}/actions/workflows/managed-agent-gate.yml/runs?head_sha=${release_sha}&per_page=20")"
    selected_run="$(
      jq -c --arg is_main "${is_main_ref}" '
        (.workflow_runs // []) as $runs
        | if $is_main == "true" then
            ([ $runs[] | select(.event == "push" and .head_branch == "main") ] | sort_by(.created_at) | reverse | .[0]) // empty
          else
            ([ $runs[] | select(.event == "push" and .head_branch == "main") ] | sort_by(.created_at) | reverse | .[0])
              // ($runs | sort_by(.created_at) | reverse | .[0])
              // empty
          end
      ' <<< "${sha_runs_json}"
    )"

    if [[ -n "${selected_run}" ]]; then
      run_id="$(jq -r '.id' <<< "${selected_run}")"
      run_event="$(jq -r '.event // ""' <<< "${selected_run}")"
      run_branch="$(jq -r '.head_branch // ""' <<< "${selected_run}")"
      run_status="$(jq -r '.status // "unknown"' <<< "${selected_run}")"
      run_url="$(jq -r '.html_url // ""' <<< "${selected_run}")"
      gate_attempt=""
      if [[ "${GITHUB_EVENT_NAME:-}" == "schedule" && "${is_main_ref}" == "true" && ( "${run_status}" == "queued" || "${run_status}" == "in_progress" ) ]]; then
        gate_attempt="$(jq -r '.run_attempt // empty' <<< "${selected_run}")"
        if [[ ! "${run_id}" =~ ^[1-9][0-9]*$ || ! "${gate_attempt}" =~ ^[1-9][0-9]*$ ]]; then
          echo "::error::Cannot identify the pending Managed Agent gate run and attempt for ${release_sha}."
          exit 1
        fi
        echo "::notice::Waiting for Managed Agent gate ${run_id} (attempt ${gate_attempt}) for ${release_sha}: ${run_url}"
        # Up to 25 minutes (50 x 30s) covers queued SDK Java (fast) runs; keep
        # prepare's timeout-minutes in release.yml well above this wait budget.
        for ((poll = 0; poll < 50; poll++)); do
          sleep 30
          selected_run="$(query_github_api_json "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}" 'type == "object" and (.status | type == "string")')"
          if ! jq -e --arg id "${run_id}" --arg attempt "${gate_attempt}" --arg sha "${release_sha}" '
            (.id | tostring) == $id and (.run_attempt | tostring) == $attempt
            and .head_sha == $sha and .event == "push" and .head_branch == "main"
          ' <<< "${selected_run}" >/dev/null; then
            echo "::error::Managed Agent gate ${run_id} changed identity while waiting for ${release_sha}; refusing to release."
            exit 1
          fi
          run_status="$(jq -r '.status' <<< "${selected_run}")"
          if [[ "${run_status}" != "queued" && "${run_status}" != "in_progress" ]]; then
            break
          fi
        done
      fi
      run_conclusion="$(jq -r '.conclusion // "null"' <<< "${selected_run}")"
      if [[ "${run_status}" != "completed" || "${run_conclusion}" != "success" ]]; then
        echo "::error::Managed Agent gate is not green for ${release_sha} (run ${run_id}: status=${run_status}, conclusion=${run_conclusion}, url=${run_url}). Wait for it to pass or fix main before cutting a release (or pass force_skip_tests=true for an emergency override)."
        exit 1
      fi
      run_java_state="$(classify_managed_agent_gate_run "${run_id}")"
      if [[ -n "${gate_attempt}" ]]; then
        # The run-level jobs endpoint includes successes retained by a partial
        # rerun. Make sure it didn't switch to a newer attempt during that read.
        current_run="$(query_github_api_json "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}" 'type == "object" and (.status | type == "string")')"
        if ! jq -e --arg attempt "${gate_attempt}" '
          (.run_attempt | tostring) == $attempt and .status == "completed" and .conclusion == "success"
        ' <<< "${current_run}" >/dev/null; then
          echo "::error::Managed Agent gate ${run_id} changed while verifying Java jobs; refusing to release."
          exit 1
        fi
      fi
      case "${run_java_state}" in
        executed)
          echo "Managed Agent Java gate passed for ${release_sha} (run ${run_id}: ${run_url})."
          exit 0
          ;;
        skipped)
          require_inherited_gate="${is_main_ref}"
          if [[ "${run_event}" == "push" && "${run_branch}" == "main" ]]; then
            require_inherited_gate="true"
          fi
          verify_inherited_java_gate_on_first_parent \
            "${release_sha}" \
            "${require_inherited_gate}" \
            "Managed Agent gate run ${run_id} for ${release_sha} skipped Java checks (tier=none)"
          exit 0
          ;;
        *)
          echo "::error::Could not determine Java job execution state for Managed Agent gate run ${run_id}."
          exit 1
          ;;
      esac
    fi

    if [[ "${is_main_ref}" != "true" ]]; then
      echo "::notice::No managed-agent-gate.yml run found for non-main ref '${release_ref}' (${release_sha}); build_managed_runtime will verify packaging and surface parity on this commit."
      exit 0
    fi

    commit_message="$(git log -1 --pretty=%B "${release_sha}" 2>/dev/null || true)"
    if grep -Eiq '\[(skip ci|ci skip|no ci|skip actions|actions skip)\]' <<< "${commit_message}"; then
      verify_inherited_java_gate_on_first_parent \
        "${release_sha}" \
        "true" \
        "Commit ${release_sha} carries a skip-CI directive"
      exit 0
    fi

    echo "::error::No managed-agent-gate.yml run found for main commit ${release_sha}. Wait for main CI to trigger and pass before cutting a release (or pass force_skip_tests=true for an emergency override)."
    exit 1
    ;;

  build-managed-runtime)
    gh_scripts_dir="$(dirname "$0")"
    if [[ ! -f packages/managed-agent-server/pom.xml ]]; then
      echo "::notice::packages/managed-agent-server/pom.xml is absent on this ref; skipping Managed runtime build."
      echo "has_runtime=false" >> "${GITHUB_OUTPUT:?}"
      exit 0
    fi
    if [[ -f packages/serve/src/managed-runtime-manifest.json ]]; then
      node "${gh_scripts_dir}/managed-runtime-manifest.mjs" assert-unpinned \
        --manifest packages/serve/src/managed-runtime-manifest.json
    fi

    scripts_dir="$(dirname "$0")/../../scripts"
    out_dir="dist/managed-runtime"
    build_timestamp="$(git show -s --format=%cI HEAD)"
    default_retry_flags='-Daether.connector.basic.threads=2 -Daether.connector.http.retryHandler.serviceUnavailable=429,502,503,504 -Daether.connector.http.retryHandler.count=8 -Daether.connector.http.retryHandler.interval=10000'
    read -r -a maven_retry_flags <<< "${MAVEN_RETRY_FLAGS:-${default_retry_flags}}"

    mvn --version

    (
      cd packages/sdk-java/qwencode
      mvn --batch-mode --no-transfer-progress "${maven_retry_flags[@]}" \
        -Dproject.build.outputTimestamp="${build_timestamp}" \
        -Dgpg.skip=true \
        clean install
    )

    (
      cd packages/managed-agent-server
      mvn --batch-mode --no-transfer-progress "${maven_retry_flags[@]}" \
        org.codehaus.mojo:versions-maven-plugin:2.18.0:set \
        -DnewVersion="${RELEASE_VERSION:?}" \
        -DgenerateBackupPoms=false

      reactor_args=()
      if [[ -f verification/pom.xml ]]; then
        reactor_args=(-pl '!verification')
      fi

      mvn --batch-mode --no-transfer-progress "${maven_retry_flags[@]}" \
        "${reactor_args[@]}" \
        -Pcentral-release \
        -Dproject.build.outputTimestamp="${build_timestamp}" \
        -DskipTests \
        -Dgpg.skip=true \
        clean install

      if [[ -f verification/pom.xml ]]; then
        if [[ -f verification/src/test/java/com/alibaba/qwen/code/managedagent/api/ManagedSurfaceCaptureTest.java ]]; then
          mvn --batch-mode --no-transfer-progress "${maven_retry_flags[@]}" \
            -pl verification \
            -Dtest=ManagedSurfaceCaptureTest \
            test
        fi
        if [[ -f verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedAgentPackagingIT.java ]]; then
          mvn --batch-mode --no-transfer-progress "${maven_retry_flags[@]}" \
            -pl verification \
            initialize surefire:test@artifact-packaging
        fi
      fi
    )

    runtime_jar="packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-${RELEASE_VERSION}-exec.jar"
    if [[ ! -f "${runtime_jar}" ]]; then
      runtime_jar="packages/managed-agent-server/server/target/qwen-managed-agent-server-${RELEASE_VERSION}-exec.jar"
    fi
    if [[ ! -f "${runtime_jar}" ]]; then
      runtime_jar="packages/managed-agent-server/target/qwen-managed-agent-server-${RELEASE_VERSION}-exec.jar"
    fi
    if [[ ! -f "${runtime_jar}" ]]; then
      runtime_jar="packages/managed-agent-server/target/qwen-managed-agent-server-${RELEASE_VERSION}.jar"
    fi
    if [[ ! -f "${runtime_jar}" ]]; then
      echo "::error::Built Managed runtime executable JAR not found for version ${RELEASE_VERSION}."
      exit 1
    fi

    if ! unzip -p "${runtime_jar}" META-INF/MANIFEST.MF | tr -d '\r' | grep -Fx 'Main-Class: org.springframework.boot.loader.launch.JarLauncher' >/dev/null; then
      echo "::error::${runtime_jar} does not declare Spring Boot JarLauncher in META-INF/MANIFEST.MF."
      exit 1
    fi

    rm -rf -- "${out_dir}"
    node "${scripts_dir}/managed-runtime-release.js" \
      --jar "${runtime_jar}" \
      --version "${RELEASE_VERSION}" \
      --out-dir "${out_dir}"

    asset_name="qwen-managed-agent-server-${RELEASE_VERSION}.jar"
    staged_jar="${out_dir}/${asset_name}"
    staged_sha_file="${staged_jar}.sha256"
    if [[ ! -s "${staged_jar}" || ! -s "${staged_sha_file}" ]]; then
      echo "::error::Staged Managed runtime artifacts are missing in ${out_dir}."
      exit 1
    fi
    asset_sha256="$(compute_sha256_file "${staged_jar}")"
    expected_sha_line="${asset_sha256}  ${asset_name}"
    actual_sha_line="$(tr -d '\r\n' < "${staged_sha_file}")"
    if [[ "${actual_sha_line}" != "${expected_sha_line}" ]]; then
      echo "::error::Staged checksum file ${staged_sha_file} does not match staged JAR SHA-256."
      exit 1
    fi

    max_jar_bytes="$(node "${gh_scripts_dir}/managed-runtime-manifest.mjs" max-jar-bytes)"
    if [[ ! "${max_jar_bytes}" =~ ^[1-9][0-9]*$ ]]; then
      echo "::error::Could not determine Managed runtime JAR size limit."
      exit 1
    fi
    asset_size="$(wc -c < "${staged_jar}" | tr -d '[:space:]')"
    if [[ ! "${asset_size}" =~ ^[1-9][0-9]*$ ]]; then
      echo "::error::Could not determine staged Managed runtime JAR size."
      exit 1
    fi
    if (( asset_size > max_jar_bytes )); then
      echo "::error::Staged Managed runtime JAR (${asset_size} bytes) exceeds the CLI download limit of ${max_jar_bytes} bytes (256 MiB)."
      exit 1
    fi

    {
      echo "has_runtime=true"
      echo "asset_name=${asset_name}"
      echo "asset_sha256=${asset_sha256}"
      echo "asset_size=${asset_size}"
    } >> "${GITHUB_OUTPUT:?}"
    if [[ -f packages/serve/src/managed-runtime-manifest.json ]]; then
      workflow_root="$(cd "${gh_scripts_dir}/../.." && pwd)"
      node "${gh_scripts_dir}/managed-runtime-manifest.mjs" compute-input-key \
        --root "${PWD}" \
        --ref HEAD \
        --workflow-root "${workflow_root}" \
        --github-output "${GITHUB_OUTPUT:?}"
    else
      echo "managed_runtime_input_key=" >> "${GITHUB_OUTPUT:?}"
    fi
    ;;

  verify-managed-runtime-artifact)
    gh_scripts_dir="$(dirname "$0")"
    asset_name="qwen-managed-agent-server-${RELEASE_VERSION:?}.jar"
    jar_path="${MANAGED_RUNTIME_DIR:?}/${asset_name}"
    sha_path="${jar_path}.sha256"
    expected_sha="${EXPECTED_SHA256:?}"

    if [[ ! "${expected_sha}" =~ ^[a-f0-9]{64}$ ]]; then
      echo "::error::Invalid EXPECTED_SHA256 value: ${expected_sha}"
      exit 1
    fi
    if [[ ! -s "${jar_path}" || ! -s "${sha_path}" ]]; then
      echo "::error::Downloaded Managed runtime artifact missing in ${MANAGED_RUNTIME_DIR}."
      exit 1
    fi
    max_jar_bytes="$(node "${gh_scripts_dir}/managed-runtime-manifest.mjs" max-jar-bytes)"
    if [[ ! "${max_jar_bytes}" =~ ^[1-9][0-9]*$ ]]; then
      echo "::error::Could not determine Managed runtime JAR size limit."
      exit 1
    fi
    actual_size="$(wc -c < "${jar_path}" | tr -d '[:space:]')"
    if (( actual_size > max_jar_bytes )); then
      echo "::error::Downloaded Managed runtime JAR (${actual_size} bytes) exceeds the CLI download limit of ${max_jar_bytes} bytes (256 MiB)."
      exit 1
    fi
    actual_sha="$(compute_sha256_file "${jar_path}")"
    if [[ "${actual_sha}" != "${expected_sha}" ]]; then
      echo "::error::Downloaded Managed runtime JAR SHA-256 mismatch: expected ${expected_sha}, got ${actual_sha}."
      exit 1
    fi
    actual_sha_line="$(tr -d '\r\n' < "${sha_path}")"
    expected_sha_line="${expected_sha}  ${asset_name}"
    if [[ "${actual_sha_line}" != "${expected_sha_line}" ]]; then
      echo "::error::Downloaded Managed runtime checksum file mismatch: expected '${expected_sha_line}', got '${actual_sha_line}'."
      exit 1
    fi
    if ! unzip -p "${jar_path}" META-INF/MANIFEST.MF | tr -d '\r' | grep -Fx 'Main-Class: org.springframework.boot.loader.launch.JarLauncher' >/dev/null; then
      echo "::error::Downloaded ${jar_path} does not declare Spring Boot JarLauncher in META-INF/MANIFEST.MF."
      exit 1
    fi
    echo "Verified Managed runtime artifact ${asset_name} (sha256=${actual_sha})."
    ;;

  publish-managed-runtime-oss)
    scripts_dir="$(dirname "$0")/../../scripts"
    bucket="${ALIYUN_OSS_BUCKET:-qwen-code-assets}"
    oss_public_base="https://${bucket}.oss-cn-hangzhou.aliyuncs.com"
    wait_seconds="${OSS_WAIT_SECONDS:-180}"
    asset_name="qwen-managed-agent-server-${RELEASE_VERSION:?}.jar"

    tmp_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/ossutil-managed-runtime.XXXXXX")"
    ossutil_config="${tmp_dir}/.ossutilconfig"
    trap 'rm -rf -- "${tmp_dir}"' EXIT

    setup_pinned_ossutil "${tmp_dir}" "${ossutil_config}"

    missing_assets=()
    for asset in "${asset_name}" "${asset_name}.sha256"; do
      local_file="${MANAGED_RUNTIME_DIR:?}/${asset}"
      if [[ ! -f "${local_file}" ]]; then
        echo "::error::Local Managed runtime asset missing for OSS upload: ${local_file}"
        exit 1
      fi
      oss_state="$(
        node "${scripts_dir}/managed-runtime-release.js" \
          --check-oss "oss://${bucket}/releases/qwen-code/${RELEASE_TAG}/${asset}" \
          --config "${ossutil_config}" \
          --file "${local_file}"
      )"
      if [[ "${oss_state}" == "missing" ]]; then
        missing_assets+=("${local_file}")
      elif [[ "${oss_state}" != "present" ]]; then
        echo "::error::Unexpected OSS preflight state '${oss_state}' for ${asset}."
        exit 1
      fi
    done

    if (( ${#missing_assets[@]} > 0 )); then
      node "${scripts_dir}/upload-aliyun-oss-assets.js" \
        --bucket "${bucket}" \
        --prefix "releases/qwen-code/${RELEASE_TAG}" \
        --config "${ossutil_config}" \
        "${missing_assets[@]}"
    else
      echo "Managed runtime assets for ${RELEASE_TAG} already present on OSS with matching bytes; skipping upload."
    fi

    for asset in "${asset_name}" "${asset_name}.sha256"; do
      node "${scripts_dir}/managed-runtime-release.js" \
        --check-url "${oss_public_base}/releases/qwen-code/${RELEASE_TAG}/${asset}" \
        --file "${MANAGED_RUNTIME_DIR}/${asset}" \
        --wait-seconds "${wait_seconds}"
    done
    ;;

  resolve-managed-runtime-reuse)
    gh_scripts_dir="$(dirname "$0")"
    workflow_root="$(cd "${gh_scripts_dir}/../.." && pwd)"
    node "${gh_scripts_dir}/managed-runtime-manifest.mjs" \
      resolve-reuse \
      --root "${PWD}" \
      --ref "${RELEASE_SHA:?}" \
      --workflow-root "${workflow_root}" \
      --npm-tag "${NPM_TAG:?}" \
      --release-tag "${RELEASE_TAG:?}" \
      --release-version "${RELEASE_VERSION:?}" \
      --repo "${GITHUB_REPOSITORY:?}" \
      --oss-bucket "${ALIYUN_OSS_BUCKET:-qwen-code-assets}" \
      --verify-oss "${VERIFY_OSS_CHANNEL:-true}" \
      --github-server-url "${GITHUB_SERVER_URL:-https://github.com}" \
      --github-api-url "${GITHUB_API_URL:-https://api.github.com}" \
      --force-rebuild "${FORCE_REBUILD_MANAGED_RUNTIME:-false}" \
      --github-output "${GITHUB_OUTPUT:?}"
    ;;

  pin-managed-runtime-manifest)
    gh_scripts_dir="$(dirname "$0")"
    manifest_path="${MANAGED_RUNTIME_MANIFEST_PATH:-packages/serve/src/managed-runtime-manifest.json}"
    pin_args=(
      pin-manifest
      --manifest "${manifest_path}"
      --runtime-version "${RUNTIME_VERSION:?}"
      --server-sha256 "${RUNTIME_SHA256:?}"
      --asset-size "${RUNTIME_SIZE:?}"
    )
    if [[ -n "${REUSE_RUNTIME_VERSION:-}" || -n "${RELEASE_TAG:-}" ]]; then
      pin_args+=(
        --check-draft-pin
        --release-tag "${RELEASE_TAG:?}"
        --release-version "${RELEASE_VERSION:?}"
        --repo "${GITHUB_REPOSITORY:?}"
        --github-api-url "${GITHUB_API_URL:-https://api.github.com}"
      )
      if [[ -n "${REUSE_RUNTIME_VERSION:-}" ]]; then
        pin_args+=(--reuse-runtime-version "${REUSE_RUNTIME_VERSION}")
      fi
    fi
    node "${gh_scripts_dir}/managed-runtime-manifest.mjs" "${pin_args[@]}"
    ;;

  verify-pinned-managed-runtime-manifest)
    gh_scripts_dir="$(dirname "$0")"
    node "${gh_scripts_dir}/managed-runtime-manifest.mjs" \
      verify-pinned-bundle \
      --source-manifest "${MANAGED_RUNTIME_MANIFEST_PATH:-packages/serve/src/managed-runtime-manifest.json}" \
      --dist-manifest "${MANAGED_RUNTIME_DIST_MANIFEST_PATH:-packages/serve/dist/managed-runtime-manifest.json}" \
      --dist-dir "${MANAGED_RUNTIME_DIST_DIR:-dist}" \
      --runtime-version "${RUNTIME_VERSION:?}" \
      --server-sha256 "${RUNTIME_SHA256:?}"
    ;;

  *)
    echo "unknown release step: ${step}" >&2
    exit 2
    ;;
esac
