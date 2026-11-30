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
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflowPath = '.github/workflows/qwen-verify-cancel-on-close.yml';
const rawWorkflow = readFileSync(workflowPath, 'utf8');
const doc = parse(rawWorkflow);
const rawTriage = readFileSync('.github/workflows/qwen-triage.yml', 'utf8');
const triageDoc = parse(rawTriage);

describe('qwen-verify-cancel-on-close workflow', () => {
  it('triggers only on pull_request_target closed with per-PR concurrency, minimal permissions, and no checkout', () => {
    expect(doc.on).toEqual({
      pull_request_target: { types: ['closed'] },
    });
    expect(doc.permissions).toEqual({});
    expect(doc.concurrency).toEqual({
      group:
        'qwen-verify-cancel-on-close-${{ github.event.pull_request.number }}',
      'cancel-in-progress': false,
    });
    const job = doc.jobs['cancel-verify'];
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(8);
    expect(job.permissions).toEqual({
      actions: 'write',
      issues: 'write',
      'pull-requests': 'read',
    });
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(rawWorkflow).not.toContain('actions/checkout');
    const step = job.steps[0];
    expect(step.run).not.toContain('${{');
    expect(step.env.PR_NUMBER).toBe('${{ github.event.pull_request.number }}');
    expect(step.env.PR_HEAD_REPO).toBe(
      '${{ github.event.pull_request.head.repo.full_name }}',
    );
    expect(step.env.PR_HEAD_BRANCH).toBe(
      '${{ github.event.pull_request.head.ref }}',
    );
    expect(step.env.PR_CLOSED_AT).toBe(
      '${{ github.event.pull_request.closed_at || github.event.pull_request.merged_at || github.event.pull_request.updated_at }}',
    );
    expect(step.env.VERIFY_BOT_LOGIN).toBe(
      "${{ vars.REVIEW_BOT_LOGIN || 'qwen-code-review-bot' }}",
    );
  });

  // R1-4: producer contract pinned directly against qwen-triage.yml.
  it('reads and pins the producer job key, run-name PR anchor, and status markers from qwen-triage.yml', () => {
    expect(triageDoc.jobs.verify).toBeTruthy();
    expect(triageDoc.jobs.verify.name).toBeUndefined(); // API job name must be `verify`
    expect(triageDoc['run-name']).toContain('PR/Issue #');
    // The consumer anchors its display_title regex to this exact prefix.
    expect(triageDoc['run-name'].startsWith('Qwen Triage — PR/Issue #')).toBe(
      true,
    );
    expect(rawWorkflow).toContain('^Qwen Triage — PR/Issue #');
    // R3-7: pin the COMPOSITION, not two independent substrings. A single
    // space after `#` keeps both substring assertions green while no real
    // title can ever match the consumer's regex.
    expect(triageDoc['run-name']).toMatch(
      /^Qwen Triage — PR\/Issue #\$\{\{ github\.event\.pull_request\.number /,
    );
    const rendered = triageDoc['run-name'].replace(/\$\{\{[^}]*\}\}/, '42');
    const consumerRe = rawWorkflow.match(
      /test\("(\^Qwen Triage — PR\/Issue #)" \+ \(\$pr \| tostring\) \+ /,
    );
    expect(consumerRe).toBeTruthy();
    expect(rawWorkflow).toContain('+ ($pr | tostring) + "$")');
    expect(new RegExp(`${consumerRe[1]}42$`).test(rendered)).toBe(true);
    expect(
      new RegExp(`${consumerRe[1]}42$`).test(
        rendered.replace('PR/Issue #42', 'PR/Issue # 42'),
      ),
    ).toBe(false);
    expect(triageDoc['run-name']).toContain('github.event.pull_request.number');
    expect(triageDoc['run-name']).toContain('github.event.issue.number');
    const verifyRun = triageDoc.jobs.verify.steps
      .map((s) => s.run ?? '')
      .join('\n');
    for (const marker of [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-state=running -->',
      'verify-run=',
    ]) {
      expect(verifyRun).toContain(marker);
      expect(rawWorkflow).toContain(marker);
    }
    expect(rawWorkflow).toContain('PR/Issue #');
  });

  it('cancels push, redirected-PR, empty-PR, and comment runs while protecting reopened PRs and rejecting forgeries', () => {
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
      // - 1001: in_progress verify run for PR 42 (legacy display_title) -> MUST cancel
      // - 1002: queued verify run for PR 42 (also in in_progress) -> MUST cancel ONCE
      // - 1003: triage-only run for PR 42 (`verify` skipped) -> MUST NOT cancel
      // - 1004: verify run for another PR (9999) -> MUST NOT cancel
      // - 1005: issue_comment run with unrelated [84,8,2,42] -> MUST NOT cancel via S1
      // - 1006: queued verify run for PR 42 returning HTTP 409 -> tolerated
      // - 1007: queued verify run whose `pull_requests` cleared to `[]` -> MUST cancel
      // - 1008: queued run with `pull_requests: []` for ANOTHER branch -> MUST NOT cancel
      // - 1009: new push run created AFTER PR_CLOSED_AT (reopen) -> MUST NOT cancel
      // - 1010: queued run whose `pull_requests` redirected to another open PR [43]
      //         on same head_branch, but display_title pins PR 42 -> MUST cancel
      // - 1011: queued run for PR 9999 sharing head_branch, display_title pins 9999 -> MUST NOT cancel
      // - 1015: queued run for PR 423 (near-miss prefix of 42) sharing head_branch -> MUST NOT cancel
      // - 1016: legacy run whose COMMIT SUBJECT merely mentions PR/Issue #42 -> MUST NOT cancel
      // - 1012: verify run whose GET /jobs fails -> warning + skip, not cancelled
      // - 1013: verify run whose GET /actions/runs/1013 fails -> warning + skip, not cancelled
      // - 1014: verify run whose POST /cancel fails with HTTP 500 -> warning, not cancelled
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
  if [ "$rid" = "1006" ]; then
    echo "gh: Cannot cancel a workflow run that is completed (HTTP 409)" >&2
    exit 1
  fi
  if [ "$rid" = "1014" ]; then
    echo "gh: Internal Server Error (HTTP 500)" >&2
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
  if [ "\${STUB_PR_STATE:-closed}" = "fail" ]; then exit 1; fi
  # Transient blip on the first read only; the retry must recover.
  if [ -n "\${STUB_STATE_FAIL_ONCE:-}" ] && [ "$n" = "1" ]; then exit 1; fi
  # Pre-flight succeeds, every later read is unreadable.
  if [ -n "\${STUB_STATE_FAIL_AFTER_FIRST:-}" ] && [ "$n" -gt 1 ]; then exit 1; fi
  # Reopen mid-sweep: closed for the pre-flight, open from the second read.
  if [ -n "\${STUB_REOPEN_AFTER_FIRST:-}" ] && [ "$n" -gt 1 ]; then echo open; exit 0; fi
  echo "\${STUB_PR_STATE:-closed}"
  exit 0
fi
if [[ "$all" == *"workflows/qwen-triage.yml/runs"* ]]; then
  printf '%s\\n' "$all" >> "$RUN_LIST_LOG"
  if [ -n "\${STUB_FAIL_LIST_RUNS:-}" ]; then exit 1; fi
  if [ -n "\${STUB_EMPTY:-}" ]; then echo '{"workflow_runs":[]}'; exit 0; fi
  case "$all" in
    *"status=in_progress"*)
      cat <<JSON
{"workflow_runs":[
  {"id":1001,"event":"pull_request_target","display_title":"commit title A","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1002,"event":"pull_request_target","display_title":"commit title B","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1003,"event":"pull_request_target","display_title":"commit title C","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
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
  {"id":1002,"event":"pull_request_target","display_title":"commit title B","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1006,"event":"pull_request_target","display_title":"commit title F","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1007,"event":"pull_request_target","display_title":"commit title G","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1008,"event":"pull_request_target","display_title":"commit title H","created_at":"${T_BEFORE}","head_branch":"feat/unrelated","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1010,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":43}]},
  {"id":1011,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #9999","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":9999}]},
  {"id":1015,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #423","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":423}]},
  {"id":1016,"event":"pull_request_target","display_title":"fix: mention PR/Issue #42 in docs","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1017,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42 run-name: pin the number","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":100}]},
  {"id":1018,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #100 run-name: pin","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1019,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]}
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
  if [ -n "\${STUB_FAIL_LIST_COMMENTS:-}" ]; then exit 1; fi
  if [ -n "\${STUB_EMPTY:-}" ]; then echo '[]'; exit 0; fi
  if [ "\${PR_NUMBER}" != "42" ]; then echo '[]'; exit 0; fi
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
  printf '%s\\n' "$rid" >> "$FORCE_LOG"
  echo '{}'
  exit 0
fi
if [[ "$all" == *"actions/runs/"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+).*#\\1#')"
  if [ "$rid" = "1013" ]; then exit 1; fi
  # The read-back asks for .status only; honour that shape separately
  # from the full-object inspect the candidate filter uses.
  if [[ "$all" == *"--jq .status"* ]]; then
    forced=0
    [ -f "$FORCE_LOG" ] && grep -qx "$rid" "$FORCE_LOG" && forced=1
    case "\${STUB_RUN_STATUS_MODE:-}" in
      needs_force) [ "$forced" = 1 ] && echo completed || echo in_progress ;;
      never) echo in_progress ;;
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
      writeFileSync(join(dir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', {
        mode: 0o755,
      });
      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      const stateCalls = join(dir, 'state-calls.log');
      const cancel1019 = join(dir, 'cancel-1019.log');
      const forceLog = join(dir, 'force-cancel.log');
      const patchLog = join(dir, 'comment-patch.log');
      const invoke = (extraEnv = {}) => {
        writeFileSync(cancels, '');
        writeFileSync(runListCalls, '');
        writeFileSync(summary, '');
        writeFileSync(stateCalls, '');
        writeFileSync(cancel1019, '');
        writeFileSync(forceLog, '');
        writeFileSync(patchLog, '');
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
            PATCH_LOG: patchLog,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_STEP_SUMMARY: summary,
            PR_NUMBER: '42',
            PR_HEAD_REPO: 'QwenLM/qwen-code',
            PR_HEAD_BRANCH: 'feat/my-pr',
            PR_CLOSED_AT: T_CLOSE,
            VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
            STUB_PR_STATE: 'closed',
            ...extraEnv,
          },
        });
        expect(res.status, res.stderr).toBe(0);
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
          patchedIds: readFileSync(patchLog, 'utf8')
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

      // Same-repo closed PR. Cancel ATTEMPTS, in candidate order: legacy
      // 1001/1002 (1002 deduped across statuses), 1014 (HTTP 500 -> warned,
      // loop continues), 1006 (HTTP 409 -> tolerated), empty-pull_requests
      // 1007, redirected-pull_requests 1010 (display_title pins PR 42), and
      // comment run 2001. Five of the seven attempts succeed.
      // Never attempted: triage-only 1003, other PR 1004/1011, near-miss
      // #423 1015, commit-subject mention 1016, unattributed 1005, unrelated
      // branch 1008, post-close 1009/2009, inspect-fail 1012/1013, finalized
      // 2002, forged 2003, body-quoted 2004, ci.yml 2005.
      const sameRepo = invoke();
      expect(sameRepo.runListCalled).toBe(true);
      expect(sameRepo.cancelledIds).toEqual([
        '1001',
        '1002',
        '1014',
        '1014',
        '1014',
        '1006',
        '1007',
        '1010',
        '1018',
        '1019',
        '1019',
        '2001',
      ]);
      expect(sameRepo.summary).toContain(
        'cancelled 7 active verify run(s) (checked 14, skipped 5, failed 1)',
      );
      // R3-5: the cancel itself retries — 1019 fails once with 500 then lands.
      expect(readFileSync(cancel1019, 'utf8').trim().split('\n').length).toBe(
        2,
      );
      // R3-1: a legacy run whose commit subject merely STARTS with the pin
      // prefix is still legacy. 1017 belongs to PR 100 -> never cancelled;
      // 1018 is PR 42's own legacy run -> must still be cancelled.
      expect(sameRepo.cancelledIds).not.toContain('1017');
      expect(sameRepo.cancelledIds).toContain('1018');
      expect(sameRepo.stdout).toContain(
        '::warning::Could not inspect run 1013; skipping cancel.',
      );
      expect(sameRepo.stdout).toContain(
        '::warning::Could not inspect jobs for run 1012; skipping cancel.',
      );
      expect(sameRepo.stdout).toContain(
        '::warning::Failed to cancel run 1014: gh: Internal Server Error (HTTP 500)',
      );
      expect(sameRepo.stdout).toContain(
        'Run 1006 already finished or cancelled (HTTP 409).',
      );

      // Fork PR: skips pull_request_target run listing, still cancels 2001.
      const forkPr = invoke({ PR_HEAD_REPO: 'external-user/qwen-code' });
      expect(forkPr.runListCalled).toBe(false);
      expect(forkPr.cancelledIds).toEqual(['2001']);
      expect(forkPr.summary).toContain('cancelled 1 active verify run(s)');

      // Delayed close job arriving AFTER the PR was reopened / unreadable state.
      for (const state of ['open', 'fail']) {
        const reopened = invoke({ STUB_PR_STATE: state });
        expect(reopened.cancelledIds, `state=${state}`).toEqual([]);
        expect(reopened.runListCalled, `state=${state}`).toBe(false);
      }

      // Zero candidates: both sources confirmed empty -> explicit summary line.
      const empty = invoke({ STUB_EMPTY: '1' });
      expect(empty.cancelledIds).toEqual([]);
      expect(empty.summary).toContain(
        'No active verify runs found for closed PR #42',
      );
      expect(empty.summary).not.toContain('lookup incomplete');

      // Listing failures: must warn and NOT claim "No active verify runs found".
      for (const failEnv of [
        { STUB_FAIL_LIST_RUNS: '1' },
        { STUB_FAIL_LIST_COMMENTS: '1' },
      ]) {
        const failedList = invoke({ STUB_EMPTY: '1', ...failEnv });
        expect(failedList.cancelledIds).toEqual([]);
        expect(failedList.summary).toContain('lookup incomplete');
        expect(failedList.summary).toContain('Warning: failed to list');
        expect(failedList.summary).not.toContain(
          'No active verify runs found for closed PR #42',
        );
      }

      // No bot login: comment attribution never ran, so a zero-candidate
      // sweep must not be reported as a complete lookup either.
      const noBot = invoke({ STUB_EMPTY: '1', VERIFY_BOT_LOGIN: '' });
      expect(noBot.cancelledIds).toEqual([]);
      expect(noBot.summary).toContain('lookup incomplete');
      expect(noBot.summary).not.toContain(
        'No active verify runs found for closed PR #42',
      );

      // R2-1 (Critical): two same-repo PRs share `feat/my-pr`, so GitHub lists
      // BOTH numbers on each run. Closing PR 43 must NOT reach run 1010, whose
      // title pins PR 42 and which is still A's in-flight round — the legacy
      // `pull_requests` arm is gated off whenever a pin is present. The
      // un-pinned legacy run 1007 (empty pull_requests, same branch) still goes.
      const otherPr = invoke({ PR_NUMBER: '43' });
      expect(otherPr.cancelledIds).toEqual(['1007']);
      expect(otherPr.summary).toContain('cancelled 1 active verify run(s)');

      // R2-4: one transient 5xx on the live-state read must be retried, not
      // reported as "the PR was reopened".
      const blip = invoke({ STUB_STATE_FAIL_ONCE: '1' });
      expect(blip.cancelledIds).toEqual(sameRepo.cancelledIds);
      expect(blip.stateCalls).toBeGreaterThan(1);
      expect(blip.summary).not.toContain('no longer closed');

      // R2-4: an unreadable state is annotated, never passed off as a fact.
      const unreadable = invoke({ STUB_PR_STATE: 'fail' });
      expect(unreadable.cancelledIds).toEqual([]);
      expect(unreadable.stateCalls).toBe(3);
      expect(unreadable.stdout).toContain(
        '::warning::Could not confirm PR #42 state; refusing to cancel.',
      );
      expect(unreadable.summary).toContain('Could not confirm PR #42 state');
      expect(unreadable.summary).not.toContain('no longer closed');

      // R2-5(a): reopen DURING the sweep — the pre-flight reads closed, the
      // per-candidate re-check reads open, so the loop stops before cancelling.
      const midReopen = invoke({ STUB_REOPEN_AFTER_FIRST: '1' });
      expect(midReopen.cancelledIds).toEqual([]);
      expect(midReopen.summary).toContain('reopened while cancelling');

      // R2-4: an UNREADABLE re-check mid-sweep skips that candidate and keeps
      // going; it must not be reported as a reopen nor abandon the sweep.
      const midUnreadable = invoke({ STUB_STATE_FAIL_AFTER_FIRST: '1' });
      expect(midUnreadable.cancelledIds).toEqual([]);
      expect(midUnreadable.stdout).toContain(
        '::warning::Could not confirm PR #42 state before cancelling run',
      );
      expect(midUnreadable.summary).not.toContain('reopened while cancelling');
      expect(midUnreadable.stateCalls).toBeGreaterThan(6);

      // An accepted cancel is not evidence. When the run has not
      // terminated, escalate to force-cancel and only then count it.
      const needsForce = invoke({ STUB_RUN_STATUS_MODE: 'needs_force' });
      // Exactly the seven that were successfully cancelled — not the 409
      // one, not the always-500 one, and no duplicates from retry attempts.
      expect(needsForce.forcedIds).toEqual([
        '1001',
        '1002',
        '1007',
        '1010',
        '1018',
        '1019',
        '2001',
      ]);
      expect(needsForce.summary).toContain('cancelled 7 active verify run(s)');
      expect(needsForce.summary).not.toContain('did not terminate');

      // Neither cancel lands: warn, count as failed, never claim success.
      const never = invoke({ STUB_RUN_STATUS_MODE: 'never' });
      expect(never.summary).not.toContain('cancelled 7 active verify run(s)');
      expect(never.summary).toContain('did not terminate after force-cancel');
      expect(never.stdout).toContain(
        '::warning::Run 1001 accepted both cancel and force-cancel',
      );

      // The plain cancel landing must NOT trigger a force-cancel.
      expect(sameRepo.forcedIds).toEqual([]);

      // Cancelling the run also cancels publish-verify, so the sweep must
      // finalize the running receipt it orphaned — scoped to the bot's own
      // comment carrying that run id.
      // Exactly the one running receipt in the fixture (run 2001) — a
      // finalizer that lost its run-id scoping would patch it once per
      // cancelled run instead.
      expect(sameRepo.patchedIds).toEqual(['1']);
      const noBotLogin = invoke({ VERIFY_BOT_LOGIN: '' });
      expect(noBotLogin.patchedIds).toEqual([]);

      // Malformed / empty PR_NUMBER must refuse without any cancel call.
      const bad = invoke({ PR_NUMBER: '42; rm -rf /' });
      expect(bad.cancelledIds).toEqual([]);
      expect(bad.runListCalled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Dekker interlock regressions (P1 & P2-1):
  // - Comment POST must succeed (retried on transient failure) before build/agent.
  // - Post-registration state re-check must CONFIRM OPEN (fail closed on unreadable state).
  it('requires successful status registration and confirmed OPEN state before entering build/agent', () => {
    const resolveScript = triageDoc.jobs.verify.steps.find(
      (s) => s.id === 'pr',
    ).run;
    const publishScript = triageDoc.jobs['publish-verify'].steps.find(
      (s) => s.name === 'Post verification report comment',
    ).run;
    expect(resolveScript && publishScript).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'verify-dekker-'));
    try {
      const stateFile = join(dir, 'comments.json');
      const ghStub = join(dir, 'gh');
      writeFileSync(
        ghStub,
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const all = args.join(' ');
const stateFile = process.env.STATE_FILE;
const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = (arr) => fs.writeFileSync(stateFile, JSON.stringify(arr));
const bodyArg = () => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('body=@')) return fs.readFileSync(a.slice(6), 'utf8');
    if (a.startsWith('body=')) return a.slice(5);
    if ((a === '-f' || a === '-F') && args[i + 1]) {
      const v = args[i + 1];
      if (v.startsWith('body=@')) return fs.readFileSync(v.slice(6), 'utf8');
      if (v.startsWith('body=')) return v.slice(5);
    }
  }
  return '';
};
const bump = (k) => {
  const f = process.env.COUNTS_FILE;
  const o = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  o[k] = (o[k] || 0) + 1;
  fs.writeFileSync(f, JSON.stringify(o));
  return o[k];
};
if (all.includes('api user')) {
  if (process.env.STUB_FAIL_API_USER) process.exit(1);
  console.log('qwen-code-review-bot'); process.exit(0);
}
if (all.includes('/collaborators/')) { console.log('write'); process.exit(0); }
if (all.includes('--json state,isDraft,mergeable')) {
  console.log(JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE' }));
  process.exit(0);
}
if (all.includes('--json state --jq .state')) {
  const n = bump('state');
  if (process.env.STUB_FAIL_POST_STATE) process.exit(1);
  if (process.env.STUB_FAIL_POST_STATE_ONCE && n === 1) process.exit(1);
  console.log(process.env.STUB_POST_STATE || 'OPEN');
  process.exit(0);
}
if (all.includes('/pulls/') && all.includes('/files')) {
  console.log('packages/core/src/a.ts');
  process.exit(0);
}
if (all.includes('--json number,title')) {
  console.log(JSON.stringify({ number: 7, title: 't', headRefOid: 'c'.repeat(40), author: { login: 'maintainer' } }));
  process.exit(0);
}
if (all.includes('issues/comments/') && (all.includes('-X PATCH') || all.includes('--method PATCH'))) {
  const id = Number(all.match(/issues\\/comments\\/(\\d+)/)[1]);
  const arr = load();
  const item = arr.find((c) => c.id === id);
  if (!item) process.exit(1);
  item.body = bodyArg();
  save(arr);
  process.exit(0);
}
if (all.includes('/comments') && all.includes('--method GET')) {
  console.log(JSON.stringify(load()));
  process.exit(0);
}
if (all.includes('/issues/7/comments') && !all.includes('--method GET')) {
  // Resolve PR posts the status with an INLINE body (-f body=...); the
  // publisher posts the report from a FILE (-F body=@...). Fail only the
  // inline one, modelling a transient outage that has recovered by publish.
  const fileBody = args.some(
    (a, i) =>
      a.startsWith('body=@') ||
      ((a === '-f' || a === '-F') && (args[i + 1] || '').startsWith('body=@')),
  );
  if (process.env.STUB_FAIL_STATUS_POST && !fileBody) process.exit(1);
  const arr = load();
  const id = 555 + arr.length;
  arr.push({ id, user: { login: 'qwen-code-review-bot' }, body: bodyArg() });
  save(arr);
  if (!fileBody) {
    const n = bump('post');
    // Transient blip: the write never landed, the retry must succeed.
    if (process.env.STUB_FAIL_STATUS_POST_ONCE && n === 1) {
      save(load().filter((c) => c.id !== id));
      process.exit(1);
    }
    // Edge 502 AFTER the write committed: the comment exists but the client
    // saw an error. A blind re-POST would strand a duplicate running comment.
    if (process.env.STUB_POST_COMMITTED_BUT_FAILED && n === 1) process.exit(1);
  }
  process.exit(0);
}
if (all.includes('/pulls/7')) {
  // REST state is only ever open/closed — a merged PR reads closed.
  console.log(
    (process.env.STUB_POST_STATE || 'OPEN') === 'OPEN' ? 'open' : 'closed',
  );
  process.exit(0);
}
process.exit(0);
`,
        { mode: 0o755 },
      );

      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      const countsFile = join(dir, 'counts.json');
      const runChain = (extraEnv = {}) => {
        writeFileSync(stateFile, '[]');
        writeFileSync(countsFile, '{}');
        const temp = mkdtempSync(join(dir, 'run-'));
        const out = join(temp, 'out');
        writeFileSync(out, '');
        const r = spawnSync('bash', ['-c', resolveScript], {
          cwd: temp,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            STATE_FILE: stateFile,
            COUNTS_FILE: countsFile,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '9001',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_OUTPUT: out,
            GITHUB_STEP_SUMMARY: '/dev/null',
            RUNNER_TEMP: temp,
            PR_NUMBER: '7',
            RUN_URL: 'https://run/9001',
            VERIFY_TRUST: 'trusted',
            SPONSORED_OID: '',
            REVIEW_OPENAI_API_KEY: 'k',
            REVIEW_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
            OPENAI_MODEL: 'm',
            ...extraEnv,
          },
        });
        const outputs = {};
        for (const l of readFileSync(out, 'utf8').split('\n')) {
          const i = l.indexOf('=');
          if (i > 0) outputs[l.slice(0, i)] = l.slice(i + 1);
        }
        const commentsAfterResolve = JSON.parse(
          readFileSync(stateFile, 'utf8'),
        );
        const p = spawnSync('bash', ['-c', publishScript], {
          cwd: work,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            STATE_FILE: stateFile,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '9001',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_STEP_SUMMARY: '/dev/null',
            RUNNER_TEMP: temp,
            PR_NUMBER: '7',
            RUN_URL: 'https://run/9001',
            AUTOMATIC_ROUND: 'false',
            VERIFY_RESULT: r.status === 0 ? 'success' : 'failure',
            VERDICT: outputs.verdict ?? '',
            VERIFY_HEAD_OID: outputs.head_oid ?? '',
            VERIFY_JOB_HEAD_OID: outputs.head_oid ?? '',
            SKIP_REASON: outputs.skip_reason ?? '',
            PREPARE_FAILURE_PHASE: '',
            DOWNLOAD_OUTCOME: 'failure',
            ...extraEnv,
          },
        });
        expect(p.status, p.stderr).toBe(0);
        return {
          resolveStatus: r.status,
          resolveStdout: r.stdout,
          counts: JSON.parse(readFileSync(countsFile, 'utf8')),
          commentsAfterResolve,
          outputs,
          comments: JSON.parse(readFileSync(stateFile, 'utf8')),
        };
      };

      // Case 1: status posted (#555), PR CLOSED before re-check -> a real
      // decision about the PR: verdict=skipped, exit 0, comment PATCH-finalized.
      const closedAfterPost = runChain({ STUB_POST_STATE: 'CLOSED' });
      expect(closedAfterPost.resolveStatus).toBe(0);
      expect(closedAfterPost.outputs.decision).toBe('skip');
      expect(closedAfterPost.outputs.verdict).toBe('skipped');
      expect(closedAfterPost.comments).toHaveLength(1);
      expect(closedAfterPost.comments[0].body).not.toContain(
        'verify-state=running',
      );
      expect(closedAfterPost.comments[0].body).toContain('not run — skipped');

      // Case 2: registration fails after all retries AND the PR merged ->
      // infrastructure exit, and publish-verify stays silent on the closed PR.
      const postFailedAndMerged = runChain({
        STUB_FAIL_STATUS_POST: '1',
        STUB_POST_STATE: 'MERGED',
      });
      expect(postFailedAndMerged.resolveStatus).toBe(1);
      expect(postFailedAndMerged.outputs.decision).toBe('skip');
      expect(postFailedAndMerged.outputs.verdict).toBeUndefined();
      expect(postFailedAndMerged.comments).toHaveLength(0);

      // Case 3: registration alone is load-bearing — POST fails while the PR
      // is still CONFIRMED OPEN, so the state re-check cannot rescue the run.
      // An unreadable/failed API answer decides nothing about the PR, so it
      // must route to the infrastructure notice, NOT a benign skip that the
      // automatic lane would silence.
      const postFailedWhileOpen = runChain({
        STUB_FAIL_STATUS_POST: '1',
        STUB_POST_STATE: 'OPEN',
      });
      expect(postFailedWhileOpen.resolveStatus).toBe(1);
      expect(postFailedWhileOpen.outputs.decision).toBe('skip');
      expect(postFailedWhileOpen.outputs.verdict).toBeUndefined();
      expect(postFailedWhileOpen.resolveStdout).toContain(
        '::error::Could not register verify run ID after retries',
      );
      expect(postFailedWhileOpen.comments).toHaveLength(1);
      expect(postFailedWhileOpen.comments[0].body).toContain(
        'infrastructure failure',
      );
      expect(
        postFailedWhileOpen.comments.some((c) =>
          c.body.includes('verify-state=running'),
        ),
      ).toBe(false);

      // Case 4: status posted, but the post-registration state query is
      // unreadable -> fail CLOSED as infrastructure, and finalize the comment.
      const stateUnreadable = runChain({ STUB_FAIL_POST_STATE: '1' });
      expect(stateUnreadable.resolveStatus).toBe(1);
      expect(stateUnreadable.outputs.decision).toBe('skip');
      expect(stateUnreadable.outputs.verdict).toBeUndefined();
      expect(stateUnreadable.resolveStdout).toContain(
        '::error::Could not re-read PR #7 state after status registration',
      );
      expect(stateUnreadable.comments).toHaveLength(1);
      expect(stateUnreadable.comments[0].body).not.toContain(
        'verify-state=running',
      );
      expect(stateUnreadable.comments[0].body).toContain(
        'infrastructure failure',
      );

      // Case 5 (positive control): registration succeeds and state is
      // confirmed OPEN -> the guards must NOT block a normal round.
      const happyPath = runChain({ STUB_POST_STATE: 'OPEN' });
      expect(happyPath.resolveStatus).toBe(0);
      expect(happyPath.outputs.decision).toBe('run');
      expect(happyPath.outputs.head_oid).toBe('c'.repeat(40));

      // Case 6: the common trigger — the PR was MERGED after registration.
      // A confirmed non-OPEN answer is a real decision, so it stays a skip.
      const mergedAfterPost = runChain({ STUB_POST_STATE: 'MERGED' });
      expect(mergedAfterPost.resolveStatus).toBe(0);
      expect(mergedAfterPost.outputs.decision).toBe('skip');
      expect(mergedAfterPost.outputs.verdict).toBe('skipped');
      expect(mergedAfterPost.comments).toHaveLength(1);
      expect(mergedAfterPost.comments[0].body).toContain('not run — skipped');
      expect(mergedAfterPost.comments[0].body).not.toContain(
        'verify-state=running',
      );

      // R2-5(b): the retries exist for a TRANSIENT blip — pin the success path
      // and the attempt count, so `for attempt in 1 2 3` cannot shrink to 1.
      const postBlip = runChain({ STUB_FAIL_STATUS_POST_ONCE: '1' });
      expect(postBlip.resolveStatus).toBe(0);
      expect(postBlip.outputs.decision).toBe('run');
      expect(postBlip.counts.post).toBe(2);
      expect(postBlip.comments).toHaveLength(1);

      const stateBlip = runChain({ STUB_FAIL_POST_STATE_ONCE: '1' });
      expect(stateBlip.resolveStatus).toBe(0);
      expect(stateBlip.outputs.decision).toBe('run');
      expect(stateBlip.counts.state).toBe(2);

      // R2-2: the POST committed server-side but the client saw an error. The
      // retry must ADOPT that comment, not create a second `running` one that
      // publish-verify (which finalizes only the newest) would never clear.
      const adopted = runChain({ STUB_POST_COMMITTED_BUT_FAILED: '1' });
      expect(adopted.resolveStatus).toBe(0);
      expect(adopted.outputs.decision).toBe('run');
      expect(adopted.counts.post).toBe(1);
      expect(adopted.commentsAfterResolve).toHaveLength(1);
      expect(
        adopted.commentsAfterResolve.filter((c) =>
          c.body.includes('verify-state=running'),
        ),
      ).toHaveLength(1);

      // R3-2: with no bot login there is nothing to adopt by, so a committed-
      // but-failed POST must NOT be retried blindly — stop and take the
      // infrastructure exit rather than strand a duplicate running comment.
      const noIdentity = runChain({
        STUB_FAIL_API_USER: '1',
        STUB_POST_COMMITTED_BUT_FAILED: '1',
      });
      expect(noIdentity.resolveStatus).toBe(1);
      expect(noIdentity.counts.post).toBe(1);
      expect(noIdentity.commentsAfterResolve).toHaveLength(1);
      expect(noIdentity.outputs.verdict).toBeUndefined();

      // R2-5(c): the infrastructure exits were chosen for the AUTOMATIC lane's
      // silence rule — a requested round and an automatic one must both leave
      // a notice, never a silently dropped round.
      for (const env of [
        { STUB_FAIL_STATUS_POST: '1', STUB_POST_STATE: 'OPEN' },
        { STUB_FAIL_POST_STATE: '1' },
      ]) {
        const auto = runChain({ ...env, AUTOMATIC_ROUND: 'true' });
        expect(auto.resolveStatus).toBe(1);
        expect(auto.comments).toHaveLength(1);
        expect(auto.comments[0].body).toContain('infrastructure failure');
        expect(auto.comments[0].body).not.toContain('verify-state=running');
      }

      // R2-5(d): producer -> consumer marker contract, end to end. Feed the
      // body Resolve PR ACTUALLY emitted into the cancel workflow's own jq
      // filter; reordering the header must break extraction even though every
      // marker substring is still present.
      const emitted = runChain({ STUB_POST_STATE: 'OPEN' })
        .commentsAfterResolve[0].body;
      const consumer = doc.jobs['cancel-verify'].steps[0].run;
      const filter = consumer.match(
        /jq -sr --arg bot "\$VERIFY_BOT_LOGIN" \\\n\s*'([\s\S]*?)' \\\n/,
      )?.[1];
      expect(filter).toBeTruthy();
      const extract = (body) =>
        spawnSync(
          'jq',
          ['-sr', '--arg', 'bot', 'qwen-code-review-bot', filter],
          {
            input: JSON.stringify([
              { id: 1, user: { login: 'qwen-code-review-bot' }, body },
            ]),
            encoding: 'utf8',
          },
        );
      const good = extract(emitted);
      expect(good.status, good.stderr).toBe(0);
      expect(good.stdout.trim()).toBe('9001');
      // Same markers, blank line moved after the first marker line.
      const reordered = emitted.replace(
        '<!-- qwen-triage:verify -->\n',
        '<!-- qwen-triage:verify -->\n\n',
      );
      expect(reordered).toContain('<!-- qwen-triage:verify-state=running -->');
      expect(extract(reordered).stdout.trim()).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Cases 2-4 each exhaust the 3-attempt retry loop (2 x sleep 2).
  }, 60_000);
});
