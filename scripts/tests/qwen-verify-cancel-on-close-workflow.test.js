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

describe('qwen-verify-cancel-on-close workflow', () => {
  it('triggers only on pull_request_target closed with minimal permissions and no checkout', () => {
    expect(doc.on).toEqual({
      pull_request_target: { types: ['closed'] },
    });
    expect(doc.permissions).toEqual({});
    const job = doc.jobs['cancel-verify'];
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(5);
    expect(job.permissions).toEqual({ actions: 'write', issues: 'read' });
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(rawWorkflow).not.toContain('actions/checkout');
    // Never interpolate PR event expressions directly into the shell body.
    const step = job.steps[0];
    expect(step.run).not.toContain('${{');
    expect(step.env.PR_NUMBER).toBe('${{ github.event.pull_request.number }}');
    expect(step.env.PR_HEAD_REPO).toBe(
      '${{ github.event.pull_request.head.repo.full_name }}',
    );
    expect(step.env.VERIFY_BOT_LOGIN).toBe(
      "${{ vars.REVIEW_BOT_LOGIN || 'qwen-code-review-bot' }}",
    );
  });

  it('cancels unfinished push and comment verify runs for this PR without cross-PR or forged cancels', () => {
    const script = doc.jobs['cancel-verify'].steps[0].run;
    const dir = mkdtempSync(join(tmpdir(), 'verify-cancel-close-'));
    try {
      const cancels = join(dir, 'cancels.log');
      const runListCalls = join(dir, 'run-list-calls.log');
      const summary = join(dir, 'summary.md');

      // Stub `gh` serving realistic GitHub REST responses across both sources:
      // Source 1 (pull_request_target listing):
      // - 1001: in_progress verify run for PR 42 -> MUST cancel
      // - 1002: queued verify run for PR 42, ALSO returned under in_progress
      //         (status-transition overlap) -> MUST cancel ONCE
      // - 1003: in_progress run for PR 42 whose verify job is `skipped`
      //         (triage-only run) -> MUST NOT cancel
      // - 1004: in_progress verify run for another PR (9999) -> MUST NOT cancel
      // - 1005: issue_comment run for ANOTHER PR whose `pull_requests` array
      //         carries unrelated PRs [84, 8, 2, 42] -> MUST NOT cancel via S1
      // - 1006: queued verify run for PR 42 whose cancel returns HTTP 409
      //         -> MUST NOT fail the step
      //
      // Source 2 (PR 42 comments):
      // - 2001: bot-owned `verify-state=running` comment -> `issue_comment`
      //         `/verify` run (with realistic `pull_requests: [84, 8, 2]`) -> MUST cancel
      // - 2002: bot-owned finalized comment (NO `verify-state=running`) -> MUST NOT cancel
      // - 2003: non-bot user forging `verify-state=running` + `verify-run=2003` -> MUST NOT cancel
      // - 2004: bot-owned comment quoting markers in BODY (after blank line),
      //         not in header -> MUST NOT cancel
      // - 2005: bot-owned `verify-state=running` pointing at a non-triage
      //         workflow (`.github/workflows/ci.yml`) -> MUST NOT cancel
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
  echo '{}'
  exit 0
fi
if [[ "$all" == *"workflows/qwen-triage.yml/runs"* ]]; then
  printf '%s\\n' "$all" >> "$RUN_LIST_LOG"
  case "$all" in
    *"status=in_progress"*)
      cat <<'JSON'
{"workflow_runs":[
  {"id":1001,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1002,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1003,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1004,"event":"pull_request_target","pull_requests":[{"number":9999}]},
  {"id":1005,"event":"issue_comment","pull_requests":[{"number":84},{"number":8},{"number":2},{"number":42}]}
]}
JSON
      ;;
    *"status=queued"*)
      cat <<'JSON'
{"workflow_runs":[
  {"id":1002,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1006,"event":"pull_request_target","pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *) echo '{"workflow_runs":[]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"issues/42/comments"* ]]; then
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
  }
]
JSON
  exit 0
fi
if [[ "$all" == *"actions/runs/"*"/jobs"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/jobs.*#\\1#')"
  case "$rid" in
    1001) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"in_progress"}]}' ;;
    1002) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"queued"}]}' ;;
    1003) echo '{"jobs":[{"name":"triage","status":"in_progress"},{"name":"verify","status":"completed","conclusion":"skipped"}]}' ;;
    1006) echo '{"jobs":[{"name":"verify","status":"pending"}]}' ;;
    2001) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"in_progress"}]}' ;;
    *) echo '{"jobs":[{"name":"verify","status":"in_progress"}]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"actions/runs/"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+).*#\\1#')"
  case "$rid" in
    2001) echo '{"id":2001,"event":"issue_comment","path":".github/workflows/qwen-triage.yml","status":"in_progress","pull_requests":[{"number":84},{"number":8},{"number":2}]}' ;;
    2005) echo '{"id":2005,"event":"pull_request","path":".github/workflows/ci.yml","status":"in_progress"}' ;;
    *) echo "{\\"id\\":$rid,\\"event\\":\\"pull_request_target\\",\\"path\\":\\".github/workflows/qwen-triage.yml\\",\\"status\\":\\"in_progress\\"}" ;;
  esac
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      const invoke = (extraEnv = {}) => {
        writeFileSync(cancels, '');
        writeFileSync(runListCalls, '');
        writeFileSync(summary, '');
        const res = spawnSync('bash', ['-c', script], {
          cwd: work,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            CANCELS_LOG: cancels,
            RUN_LIST_LOG: runListCalls,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_STEP_SUMMARY: summary,
            PR_NUMBER: '42',
            PR_HEAD_REPO: 'QwenLM/qwen-code',
            VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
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
          summary: readFileSync(summary, 'utf8'),
        };
      };

      // Same-repo PR: cancels push runs 1001, 1002 (once), 1006 (409-tolerated)
      // AND comment-triggered /verify run 2001, while skipping triage-only 1003,
      // other PR 1004, unattributed issue_comment 1005, finalized 2002,
      // forged 2003, body-quoted 2004, and non-triage workflow 2005.
      const sameRepo = invoke();
      expect(sameRepo.runListCalled).toBe(true);
      expect(sameRepo.cancelledIds).toEqual(['1001', '1002', '1006', '2001']);
      expect(sameRepo.summary).toContain('cancelled 3 active verify run(s)');

      // Fork PR: skips pull_request_target run listing, still cancels a
      // maintainer-sponsored in-flight `/verify` run via its bot comment (2001).
      const forkPr = invoke({ PR_HEAD_REPO: 'external-user/qwen-code' });
      expect(forkPr.runListCalled).toBe(false);
      expect(forkPr.cancelledIds).toEqual(['2001']);
      expect(forkPr.summary).toContain('cancelled 1 active verify run(s)');

      // Malformed / empty PR_NUMBER must refuse without any cancel call.
      const bad = invoke({ PR_NUMBER: '42; rm -rf /' });
      expect(bad.cancelledIds).toEqual([]);
      expect(bad.runListCalled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
