/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { parse } from 'yaml';

const workflowPath = '.github/workflows/qwen-verify-cancel-on-close.yml';
export const rawWorkflow = readFileSync(workflowPath, 'utf8');
export const doc = parse(rawWorkflow);

export const withSweepHarness = (fn) => {
  const script = doc.jobs['cancel-verify'].steps[0].run;
  const dir = mkdtempSync(join(tmpdir(), 'verify-cancel-close-'));
  try {
    const cancels = join(dir, 'cancels.log');
    const runListCalls = join(dir, 'run-list-calls.log');
    const summary = join(dir, 'summary.md');

    const T_BEFORE = '2026-11-29T10:53:05Z';
    const T_CLOSE = '2026-11-29T11:38:25Z';
    const T_AFTER = '2026-11-29T11:39:10Z';

    // Stub `gh` serving realistic GitHub REST responses across both sources:
    // Source 1 (pull_request_target listing):
    // - 1001: in_progress verify run for PR 42 (pinned display_title) -> MUST cancel
    // - 1002: queued verify run for PR 42 (also in in_progress) -> MUST cancel ONCE
    // - 1003: triage-only run for PR 42 (pinned #42, verify skipped) -> MUST NOT cancel
    // - 1004: verify run for another PR (9999) -> MUST NOT cancel
    // - 1005: issue_comment run with unrelated [84,8,2,42] -> MUST NOT cancel via S1
    // - 1006: queued verify run for PR 42 returning HTTP 409 -> read-back decides
    // - 1007: queued verify run whose `pull_requests` cleared to `[]`, title pins #42 -> MUST cancel
    // - 1008: unpinned queued run with `pull_requests: []` -> MUST NOT cancel
    // - 1009: new push run created AFTER PR_CLOSED_AT (reopen) -> MUST NOT cancel
    // - 1010: queued run whose `pull_requests` redirected to another open PR [43]
    //         on same head_branch, but display_title pins PR 42 -> MUST cancel
    // - 1011: queued run for PR 9999 sharing head_branch, display_title pins 9999 -> MUST NOT cancel
    // - 1015: queued run for PR 423 (near-miss prefix of 42) sharing head_branch -> MUST NOT cancel
    // - 1016: legacy run whose COMMIT SUBJECT merely mentions PR/Issue #42 -> MUST NOT cancel
    // - 1017: crafted prefix impersonating PR/Issue #42 -> MUST NOT cancel
    // - 1021/1022: unpinned legacy runs (empty pull_requests / multi-PR pull_requests) -> MUST NOT cancel
    // - 1012: verify run whose GET /jobs fails -> warning + failed, not cancelled
    // - 1013: verify run whose GET /actions/runs/1013 fails -> warning + failed, not cancelled
    // - 1014: verify run whose POST /cancel fails with HTTP 500 -> read-back / force path
    // - 1020: already completed at inspect -> handed off directly to FINALIZE_IDS
    //
    // Source 2 (PR 42 comments):
    // - 2001: bot-owned `verify-state=running` -> `issue_comment` run (T_BEFORE) -> MUST cancel
    // - 2002: bot-owned finalized comment -> MUST NOT cancel
    // - 2003: non-bot forged comment -> MUST NOT cancel
    // - 2004: bot-owned body-quoted markers -> MUST NOT cancel
    // - 2005: bot-owned non-triage workflow -> MUST NOT cancel
    // - 2009: bot-owned post-close run -> MUST NOT cancel
    writeFileSync(
      join(dir, 'gh'),
      `#!/usr/bin/env bash
all="$*"
if [[ "$all" == *"actions/runs/"*"/cancel"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/cancel.*#\\1#')"
  printf '%s\\n' "$rid" >> "$CANCELS_LOG"
  if [ "$rid" = "2001" ] && [ -n "\${STUB_PLAIN_RATE_LIMIT_ALWAYS:-}" ]; then
    echo "gh: You have exceeded a secondary rate limit. (HTTP 403)" >&2
    exit 1
  fi
  if [ "$rid" = "1006" ]; then
    echo "gh: Cannot cancel a workflow run that is completed (HTTP 409)" >&2
    exit 1
  fi
  if [ "$rid" = "1014" ]; then
    echo "gh: Internal Server Error (HTTP 500)" >&2
    exit 1
  fi
  if [ "$rid" = "46409969008" ]; then
    echo "gh: Post \\"https://api.github.com/repos/QwenLM/qwen-code/actions/runs/46409969008/cancel\\": dial tcp: i/o timeout" >&2
    exit 1
  fi
  if [ "$rid" = "1019" ]; then
    printf 'x\\n' >> "$CANCEL_1019"
    if [ "$(wc -l < "$CANCEL_1019" | tr -d ' ')" = "1" ]; then
      echo "gh: Internal Server Error (HTTP 500)" >&2
      exit 1
    fi
  fi
  echo '{}'
  exit 0
fi
if [[ "$all" == *"pulls/\${PR_NUMBER}"* ]]; then
  printf 'x\\n' >> "$STATE_CALLS"
  n="$(wc -l < "$STATE_CALLS" | tr -d ' ')"
  # Real gh api writes non-2xx JSON/HTML error bodies to STDOUT as well as
  # stderr before exiting non-zero. Emitting stdout here pins check_pr_still_closed
  # against swallowing exit codes with \`|| true\`.
  if [ "\${STUB_PR_STATE:-closed}" = "fail" ]; then
    echo '{"message":"Bad Gateway"}'
    echo "gh: Bad Gateway (HTTP 502)" >&2
    exit 1
  fi
  # Transient blip on the first read only; the retry must recover.
  if [ -n "\${STUB_STATE_RATE_LIMIT_ONCE:-}" ] && [ "$n" = "1" ]; then
    echo '{"message":"You have exceeded a secondary rate limit."}'
    echo "gh: You have exceeded a secondary rate limit. (HTTP 403)" >&2
    exit 1
  fi
  if [ -n "\${STUB_STATE_FAIL_ONCE:-}" ] && [ "$n" = "1" ]; then
    echo '{"message":"Internal Server Error"}'
    echo "gh: Internal Server Error (HTTP 500)" >&2
    exit 1
  fi
  # Pre-flight succeeds, every later read is unreadable.
  if [ -n "\${STUB_STATE_FAIL_AFTER_FIRST:-}" ] && [ "$n" -gt 1 ]; then
    echo '{"message":"Service Unavailable"}'
    echo "gh: Service Unavailable (HTTP 503)" >&2
    exit 1
  fi
  # Reopen mid-sweep: closed for the pre-flight, open from the second read.
  if [ -n "\${STUB_REOPEN_AFTER_FIRST:-}" ] && [ "$n" -gt 1 ]; then echo open; exit 0; fi
  echo "\${STUB_PR_STATE:-closed}"
  exit 0
fi
if [[ "$all" == *"workflows/qwen-triage.yml/runs"* ]]; then
  printf '%s\\n' "$all" >> "$RUN_LIST_LOG"
  if [ -n "\${STUB_FAIL_LIST_RUNS:-}" ]; then exit 1; fi
  if [ -n "\${STUB_LIST_RUNS_BLIP_ONCE:-}" ] && [ "$(wc -l < "$RUN_LIST_LOG" | tr -d ' ')" = "1" ]; then
    echo "gh: Bad Gateway (HTTP 502)" >&2
    exit 1
  fi
  if [ -n "\${STUB_EMPTY:-}" ] || [ -n "\${STUB_EMPTY_RUNS:-}" ]; then echo '{"workflow_runs":[]}'; exit 0; fi
  case "$all" in
    *"status=in_progress"*)
      cat <<JSON
{"workflow_runs":[
  {"id":1001,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1002,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1003,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1004,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #9999","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":9999}]},
  {"id":1005,"event":"issue_comment","display_title":"commit title E","created_at":"${T_BEFORE}","head_branch":"main","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":84},{"number":8},{"number":2},{"number":42}]},
  {"id":1009,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_AFTER}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1012,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1013,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1014,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *"status=queued"*)
      cat <<JSON
{"workflow_runs":[
  {"id":1002,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1006,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1007,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1008,"event":"pull_request_target","display_title":"commit title H","created_at":"${T_BEFORE}","head_branch":"feat/unrelated","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1010,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":43}]},
  {"id":1011,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #9999","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":9999}]},
  {"id":1015,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #423","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":423}]},
  {"id":1016,"event":"pull_request_target","display_title":"fix: mention PR/Issue #42 in docs","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1017,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42 run-name: pin the number","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":100}]},
  {"id":1018,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1019,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1020,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1021,"event":"pull_request_target","display_title":"legacy: no run-name pin","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1022,"event":"pull_request_target","display_title":"legacy: multiple open PRs","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42},{"number":43}]},
  {"id":46409969008,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *) echo '{"workflow_runs":[]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"issues/comments/"* && "$all" == *"PATCH"* ]]; then
  cid="$(printf '%s' "$all" | sed -nE 's#.*issues/comments/([0-9]+).*#\\1#p')"
  printf '%s\\n' "$cid" >> "$PATCH_LOG"
  echo '{}'
  exit 0
fi
if [[ "$all" == *"issues/\${PR_NUMBER}/comments"* ]]; then
  printf 'x\\n' >> "$COMMENT_LIST_LOG"
  if [ -n "\${STUB_FAIL_LIST_COMMENTS:-}" ]; then exit 1; fi
  if [ -n "\${STUB_LIST_COMMENTS_BLIP_ONCE:-}" ] && [ "$(wc -l < "$COMMENT_LIST_LOG" | tr -d ' ')" = "1" ]; then
    echo "gh: Bad Gateway (HTTP 502)" >&2
    exit 1
  fi
  if [ -n "\${STUB_EMPTY:-}" ]; then echo '[]'; exit 0; fi
  if [ "\${PR_NUMBER}" != "42" ]; then echo '[]'; exit 0; fi
  if [ -n "\${STUB_MULTIPAGE_COMMENTS:-}" ]; then
    cat <<'JSON'
[
  {
    "id": 2,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-run=2002 -->\\n\\nFinal report"
  }
]
[
  {
    "id": 1,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\r\\n<!-- qwen-triage:verify-state=running -->\\r\\n<!-- qwen-triage:verify-run=2001 -->\\r\\n\\r\\nRunning"
  }
]
JSON
    exit 0
  fi
  cat <<'JSON'
[
  {
    "id": 1,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2001 -->\\n\\nRunning"
  },
  {
    "id": 2,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-run=2002 -->\\n\\nFinal report"
  },
  {
    "id": 3,
    "user": {"login": "random-external-user"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2003 -->\\n\\nForged"
  },
  {
    "id": 4,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-run=2004 -->\\n\\nQuoted below:\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2004 -->"
  },
  {
    "id": 5,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2005 -->\\n\\nWrong workflow"
  },
  {
    "id": 6,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2009 -->\\n\\nPost-reopen run"
  }
]
JSON
  exit 0
fi
if [[ "$all" == *"actions/runs/"*"/jobs"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/jobs.*#\\1#')"
  if [ "$rid" = "1012" ]; then exit 1; fi
  if [ "$rid" = "1001" ] && [ -n "\${STUB_INSPECT_JOBS_BLIP_ONCE:-}" ]; then
    printf 'x\\n' >> "$INSPECT_BLIP"
    if [ "$(wc -l < "$INSPECT_BLIP" | tr -d ' ')" = "1" ]; then exit 1; fi
  fi
  case "$rid" in
    1001|2001|2009|1010|1013|1014) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"in_progress"}]}' ;;
    1002|1007) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"queued"}]}' ;;
    1003) echo '{"jobs":[{"name":"triage","status":"in_progress"},{"name":"verify","status":"completed","conclusion":"skipped"}]}' ;;
    1006) echo '{"jobs":[{"name":"verify","status":"pending"}]}' ;;
    *) echo '{"jobs":[{"name":"verify","status":"in_progress"}]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"actions/runs/"*"/force-cancel"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/force-cancel.*#\\1#')"
  printf '%s\\n' "$rid" >> "$FORCE_ATTEMPTS_LOG"
  if [ "$rid" = "2001" ] && [[ "\${STUB_FORCE_THEN_403:-}\${STUB_FORCE_THEN_500:-}\${STUB_FORCE_500_THEN_THROTTLE:-}" != "" ]]; then
    printf '%s\\n' "$rid" >> "$FORCE_BLIP"
    n="$(grep -c "^$rid$" "$FORCE_BLIP" || true)"
    if [ -n "\${STUB_FORCE_500_THEN_THROTTLE:-}" ]; then
      if [ "$n" -le 2 ]; then
        echo "gh: Internal Server Error (HTTP 500)" >&2
      else
        echo "gh: You have exceeded a secondary rate limit. (HTTP 403)" >&2
      fi
    elif [ "$n" = "1" ]; then
      echo "gh: You have exceeded a secondary rate limit. (HTTP 403)" >&2
    elif [ -n "\${STUB_FORCE_THEN_403:-}" ]; then
      echo "gh: Resource not accessible by integration (HTTP 403)" >&2
    else
      echo "gh: Internal Server Error (HTTP 500)" >&2
    fi
    exit 1
  fi
  if [ -n "\${STUB_FORCE_409:-}" ]; then
    echo "gh: Cannot cancel a workflow run that is completed (HTTP 409)" >&2
    exit 1
  fi
  if [ -n "\${STUB_FORCE_LIMIT:-}" ]; then
    printf '%s\\n' "$rid" >> "$FORCE_BLIP"
    if [ "$(wc -l < "$FORCE_BLIP" | tr -d ' ')" = "1" ]; then
      echo "gh: You have exceeded a secondary rate limit. Please wait a few minutes. (HTTP 403)" >&2
      exit 1
    fi
  fi
  if [ -n "\${STUB_FORCE_LIMIT_ALWAYS:-}" ]; then
    if [ "$rid" = "2001" ]; then
      echo "gh: You have exceeded a secondary rate limit. Please wait a few minutes. (HTTP 403)" >&2
    else
      echo "gh: Resource not accessible by integration (HTTP 403)" >&2
    fi
    exit 1
  fi
  if [ -n "\${STUB_FORCE_REFUSE:-}" ]; then
    echo "gh: Resource not accessible by integration (HTTP 403)" >&2
    exit 1
  fi
  if [ -n "\${STUB_FORCE_BLIP:-}" ]; then
    printf '%s\\n' "$rid" >> "$FORCE_BLIP"
    if [ "$(wc -l < "$FORCE_BLIP" | tr -d ' ')" = "1" ]; then
      echo "gh: Bad Gateway (HTTP 502)" >&2
      exit 1
    fi
  fi
  # Only an ACCEPTED force POST terminates the run.
  printf '%s\\n' "$rid" >> "$FORCE_LOG"
  echo '{}'
  exit 0
fi
if [[ "$all" == *"actions/runs/"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+).*#\\1#')"
  if [ "$rid" = "1006" ] && [ "\${STUB_RUN_STATUS_MODE:-}" = "gone_blip" ] && [[ "$all" == *"--jq .status"* ]]; then
    printf '%s\\n' "$rid" >> "$STATUS_READS"
    if [ "$(grep -c "^$rid$" "$STATUS_READS" || true)" = "1" ]; then
      echo '{"message":"Bad Gateway"}'
      exit 1
    fi
    echo completed
    exit 0
  fi
  if [ "$rid" = "1013" ]; then exit 1; fi
  if [ "$rid" = "1001" ] && [ -n "\${STUB_INSPECT_RUN_BLIP_ONCE:-}" ] && [[ "$all" != *"--jq .status"* ]]; then
    printf 'x\\n' >> "$INSPECT_BLIP"
    if [ "$(wc -l < "$INSPECT_BLIP" | tr -d ' ')" = "1" ]; then exit 1; fi
  fi
  if [ "$rid" = "1020" ]; then
    echo '{"id":1020,"event":"pull_request_target","created_at":"2026-11-29T10:53:05Z","path":".github/workflows/qwen-triage.yml","status":"completed"}'
    exit 0
  fi
  # The read-back asks for .status only; honour that shape separately
  # from the full-object inspect the candidate filter uses.
  if [[ "$all" == *"--jq .status"* ]]; then
    forced=0
    [ -f "$FORCE_LOG" ] && grep -qx "$rid" "$FORCE_LOG" && forced=1
    case "\${STUB_RUN_STATUS_MODE:-}" in
      needs_force) [ "$forced" = 1 ] && echo completed || echo in_progress ;;
      gone_live)
        if [ "$rid" = "1006" ]; then
          [ "$forced" = 1 ] && echo completed || echo in_progress
        elif [ -f "$CANCELS_LOG" ] && grep -qx "$rid" "$CANCELS_LOG"; then
          echo completed
        else
          echo in_progress
        fi ;;
      never)
        printf '%s\\n' "$rid" >> "$STATUS_READS"
        echo in_progress ;;
      unreadable)
        echo '{"message":"Bad Gateway"}'
        exit 1 ;;
      late_land)
        printf '%s\\n' "$rid" >> "$STATUS_READS"
        if [ "$(grep -c "^$rid$" "$STATUS_READS" || true)" -ge 5 ]; then echo completed; else echo in_progress; fi ;;
      readable_then_fail)
        printf '%s\\n' "$rid" >> "$STATUS_READS"
        if [ "$(grep -c "^$rid$" "$STATUS_READS" || true)" -le 3 ]; then
          echo in_progress
        else
          echo '{"message":"Service Unavailable"}'
          exit 1
        fi ;;
      force409)
        printf '%s\\n' "$rid" >> "$STATUS_READS"
        if [ "$(grep -c "^$rid$" "$STATUS_READS" || true)" -le 1 ]; then echo in_progress; else echo completed; fi ;;
      *) if [ -f "$CANCELS_LOG" ] && grep -qx "$rid" "$CANCELS_LOG"; then echo completed; else echo in_progress; fi ;;
    esac
    exit 0
  fi
  case "$rid" in
    2001) echo '{"id":2001,"event":"issue_comment","created_at":"${T_BEFORE}","path":".github/workflows/qwen-triage.yml","status":"in_progress","pull_requests":[{"number":84},{"number":8},{"number":2}]}' ;;
    2005) echo '{"id":2005,"event":"pull_request","created_at":"${T_BEFORE}","path":".github/workflows/ci.yml","status":"in_progress"}' ;;
    2009) echo '{"id":2009,"event":"issue_comment","created_at":"${T_AFTER}","path":".github/workflows/qwen-triage.yml","status":"in_progress"}' ;;
    1009) echo '{"id":1009,"event":"pull_request_target","created_at":"${T_AFTER}","path":".github/workflows/qwen-triage.yml","status":"in_progress"}' ;;
    *) echo "{\\"id\\":$rid,\\"event\\":\\"pull_request_target\\",\\"created_at\\":\\"${T_BEFORE}\\",\\"path\\":\\".github/workflows/qwen-triage.yml\\",\\"status\\":\\"in_progress\\"}" ;;
  esac
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );

    // The escalation waits between read-backs; a no-op sleep keeps the
    // harness fast without shortening the production waits. Retry COUNTS
    // are unaffected, which is what the arms assert.
    writeFileSync(
      join(dir, 'sleep'),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\nexit 0\n',
      { mode: 0o755 },
    );
    const work = join(dir, 'work');
    mkdirSync(work, { recursive: true });
    const stateCalls = join(dir, 'state-calls.log');
    const cancel1019 = join(dir, 'cancel-1019.log');
    const forceLog = join(dir, 'force-cancel.log');
    const forceAttemptsLog = join(dir, 'force-attempts.log');
    const patchLog = join(dir, 'comment-patch.log');
    const finalizeIds = join(dir, 'finalize-ids.txt');
    const forceBlip = join(dir, 'force-blip.log');
    const sleepLog = join(dir, 'sleep.log');
    const statusReads = join(dir, 'status-reads.log');
    const commentListLog = join(dir, 'comment-list.log');
    const inspectBlip = join(dir, 'inspect-blip.log');
    const invoke = (extraEnv = {}, expectedStatus = 0) => {
      writeFileSync(cancels, '');
      writeFileSync(runListCalls, '');
      writeFileSync(summary, '');
      writeFileSync(stateCalls, '');
      writeFileSync(cancel1019, '');
      writeFileSync(forceLog, '');
      writeFileSync(forceAttemptsLog, '');
      writeFileSync(patchLog, '');
      writeFileSync(finalizeIds, '');
      writeFileSync(forceBlip, '');
      writeFileSync(sleepLog, '');
      writeFileSync(statusReads, '');
      writeFileSync(commentListLog, '');
      writeFileSync(inspectBlip, '');
      const res = spawnSync('bash', ['-c', script], {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          CANCELS_LOG: cancels,
          RUN_LIST_LOG: runListCalls,
          STATE_CALLS: stateCalls,
          CANCEL_1019: cancel1019,
          FORCE_LOG: forceLog,
          FORCE_ATTEMPTS_LOG: forceAttemptsLog,
          PATCH_LOG: patchLog,
          FINALIZE_IDS: finalizeIds,
          FORCE_BLIP: forceBlip,
          SLEEP_LOG: sleepLog,
          STATUS_READS: statusReads,
          COMMENT_LIST_LOG: commentListLog,
          INSPECT_BLIP: inspectBlip,
          GH_TOKEN: 'x',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_STEP_SUMMARY: summary,
          PR_NUMBER: '42',
          SOURCE1_ELIGIBLE: 'true',
          // Supplied deliberately as decoys: production must never read
          // PR_HEAD_REPO or PR_HEAD_BRANCH or match unpinned legacy runs.
          PR_HEAD_REPO: 'QwenLM/qwen-code',
          PR_HEAD_BRANCH: 'feat/my-pr',
          PR_CLOSED_AT: T_CLOSE,
          VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
          STUB_PR_STATE: 'closed',
          ...extraEnv,
        },
      });
      expect(res.status, res.stderr).toBe(expectedStatus);
      return {
        cancelledIds: readFileSync(cancels, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        runListCalled: readFileSync(runListCalls, 'utf8').trim().length > 0,
        forcedIds: readFileSync(forceLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        forceAttempts: readFileSync(forceAttemptsLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        patchedIds: readFileSync(patchLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        finalizeIds: readFileSync(finalizeIds, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        sleepArgs: readFileSync(sleepLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        statusReads: readFileSync(statusReads, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean),
        stateCalls: readFileSync(stateCalls, 'utf8').trim()
          ? readFileSync(stateCalls, 'utf8').trim().split('\n').length
          : 0,
        summary: readFileSync(summary, 'utf8'),
        stdout: res.stdout,
      };
    };
    fn(invoke, { cancel1019 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
