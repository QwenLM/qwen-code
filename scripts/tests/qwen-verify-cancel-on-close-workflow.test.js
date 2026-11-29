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
const triageDoc = parse(
  readFileSync('.github/workflows/qwen-triage.yml', 'utf8'),
);

describe('qwen-verify-cancel-on-close workflow', () => {
  it('triggers only on pull_request_target closed with minimal permissions and no checkout', () => {
    expect(doc.on).toEqual({
      pull_request_target: { types: ['closed'] },
    });
    expect(doc.permissions).toEqual({});
    const job = doc.jobs['cancel-verify'];
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(5);
    expect(job.permissions).toEqual({
      actions: 'write',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(rawWorkflow).not.toContain('actions/checkout');
    // Never interpolate PR event expressions directly into the shell body.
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

  it('cancels push, empty-PR-assoc queued, and comment runs while protecting reopened PRs and rejecting forgeries', () => {
    const script = doc.jobs['cancel-verify'].steps[0].run;
    const dir = mkdtempSync(join(tmpdir(), 'verify-cancel-close-'));
    try {
      const cancels = join(dir, 'cancels.log');
      const runListCalls = join(dir, 'run-list-calls.log');
      const summary = join(dir, 'summary.md');

      // Closed event timestamp: runs created at or before T_CLOSE belong to
      // this close; runs created AFTER T_CLOSE belong to a later reopen.
      const T_BEFORE = '2026-11-29T10:53:05Z';
      const T_CLOSE = '2026-11-29T11:38:25Z';
      const T_AFTER = '2026-11-29T11:39:10Z';

      // Stub `gh` serving realistic GitHub REST responses:
      // Source 1 (pull_request_target listing):
      // - 1001: in_progress verify run for PR 42 -> MUST cancel
      // - 1002: queued verify run for PR 42 (also in in_progress) -> MUST cancel ONCE
      // - 1003: triage-only run for PR 42 (`verify` skipped) -> MUST NOT cancel
      // - 1004: verify run for another PR (9999) -> MUST NOT cancel
      // - 1005: issue_comment run with unrelated [84,8,2,42] -> MUST NOT cancel via S1
      // - 1006: queued verify run for PR 42 returning HTTP 409 -> tolerated
      // - 1007: queued verify run whose `pull_requests` was cleared to `[]` by
      //         GitHub upon merge (no comment yet), matching head_branch + repo -> MUST cancel
      // - 1008: queued run with `pull_requests: []` for ANOTHER branch -> MUST NOT cancel
      // - 1009: new push run created AFTER PR_CLOSED_AT (reopen) -> MUST NOT cancel
      //
      // Source 2 (PR 42 comments):
      // - 2001: bot-owned `verify-state=running` -> `issue_comment` run (T_BEFORE) -> MUST cancel
      // - 2002: bot-owned finalized comment (no `verify-state=running`) -> MUST NOT cancel
      // - 2003: non-bot user forging `verify-state=running` + `verify-run=2003` -> MUST NOT cancel
      // - 2004: bot-owned comment quoting markers in body -> MUST NOT cancel
      // - 2005: bot-owned `verify-state=running` pointing at ci.yml -> MUST NOT cancel
      // - 2009: bot-owned `verify-state=running` for a run created AFTER T_CLOSE -> MUST NOT cancel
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
if [[ "$all" == *"pulls/42"* ]]; then
  if [ "\${STUB_PR_STATE:-closed}" = "fail" ]; then exit 1; fi
  echo "\${STUB_PR_STATE:-closed}"
  exit 0
fi
if [[ "$all" == *"workflows/qwen-triage.yml/runs"* ]]; then
  printf '%s\\n' "$all" >> "$RUN_LIST_LOG"
  case "$all" in
    *"status=in_progress"*)
      cat <<JSON
{"workflow_runs":[
  {"id":1001,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1002,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1003,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1004,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":9999}]},
  {"id":1005,"event":"issue_comment","created_at":"${T_BEFORE}","head_branch":"main","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":84},{"number":8},{"number":2},{"number":42}]},
  {"id":1009,"event":"pull_request_target","created_at":"${T_AFTER}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *"status=queued"*)
      cat <<JSON
{"workflow_runs":[
  {"id":1002,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1006,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1007,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1008,"event":"pull_request_target","created_at":"${T_BEFORE}","head_branch":"feat/unrelated","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]}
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
  case "$rid" in
    1001|2001|2009) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"in_progress"}]}' ;;
    1002|1007) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"queued"}]}' ;;
    1003) echo '{"jobs":[{"name":"triage","status":"in_progress"},{"name":"verify","status":"completed","conclusion":"skipped"}]}' ;;
    1006) echo '{"jobs":[{"name":"verify","status":"pending"}]}' ;;
    *) echo '{"jobs":[{"name":"verify","status":"in_progress"}]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"actions/runs/"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+).*#\\1#')"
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
          summary: readFileSync(summary, 'utf8'),
        };
      };

      // Same-repo closed PR: cancels push runs 1001, 1002 (once), 1006 (409),
      // merge-cleared empty-pull_requests queued run 1007 (no comment yet),
      // AND pre-close comment run 2001 — while skipping triage-only 1003,
      // other PR 1004, unattributed 1005, unrelated branch 1008, post-close
      // 1009 & 2009, finalized 2002, forged 2003, body-quoted 2004, ci.yml 2005.
      const sameRepo = invoke();
      expect(sameRepo.runListCalled).toBe(true);
      expect(sameRepo.cancelledIds).toEqual([
        '1001',
        '1002',
        '1006',
        '1007',
        '2001',
      ]);
      expect(sameRepo.summary).toContain('cancelled 4 active verify run(s)');

      // Fork PR: skips pull_request_target run listing, still cancels a
      // maintainer-sponsored in-flight `/verify` run via its bot comment (2001).
      const forkPr = invoke({ PR_HEAD_REPO: 'external-user/qwen-code' });
      expect(forkPr.runListCalled).toBe(false);
      expect(forkPr.cancelledIds).toEqual(['2001']);
      expect(forkPr.summary).toContain('cancelled 1 active verify run(s)');

      // Delayed close job arriving AFTER the PR was reopened (or unreadable
      // live PR state): must refuse to cancel anything.
      for (const state of ['open', 'fail']) {
        const reopened = invoke({ STUB_PR_STATE: state });
        expect(reopened.cancelledIds, `state=${state}`).toEqual([]);
        expect(reopened.runListCalled, `state=${state}`).toBe(false);
      }

      // Malformed / empty PR_NUMBER must refuse without any cancel call.
      const bad = invoke({ PR_NUMBER: '42; rm -rf /' });
      expect(bad.cancelledIds).toEqual([]);
      expect(bad.runListCalled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Dekker interlock regression (P1): a PR closes AFTER `Resolve PR`'s initial
  // OPEN check and BEFORE the `running` status comment is posted (e.g. during
  // up to 120s of external risk screening, or when posting the comment fails).
  // The close job scans comments, sees nothing, and exits. `Resolve PR`'s
  // post-registration live-state re-check MUST skip before build/agent, and
  // `publish-verify` MUST finalize the `running` comment if it was posted (or
  // stay silent if posting failed).
  it('closes the pre-comment TOCTOU window via post-registration state re-check in Resolve PR', () => {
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
if (all.includes('api user')) { console.log('qwen-code-review-bot'); process.exit(0); }
if (all.includes('/collaborators/')) { console.log('write'); process.exit(0); }
if (all.includes('--json state,isDraft,mergeable')) {
  // Initial check at top of Resolve PR sees OPEN before PR closes.
  console.log(JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE' }));
  process.exit(0);
}
if (all.includes('--json state --jq .state')) {
  // Post-registration re-check sees PR closed in the meantime.
  console.log(process.env.STUB_POST_STATE || 'CLOSED');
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
  if (process.env.STUB_FAIL_STATUS_POST) process.exit(1);
  const arr = load();
  arr.push({ id: 555, user: { login: 'qwen-code-review-bot' }, body: bodyArg() });
  save(arr);
  process.exit(0);
}
if (all.includes('/pulls/7')) {
  console.log('closed');
  process.exit(0);
}
process.exit(0);
`,
        { mode: 0o755 },
      );

      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      const runChain = (extraEnv = {}) => {
        writeFileSync(stateFile, '[]');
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
        expect(r.status, r.stderr).toBe(0);
        const outputs = {};
        for (const l of readFileSync(out, 'utf8').split('\n')) {
          const i = l.indexOf('=');
          if (i > 0) outputs[l.slice(0, i)] = l.slice(i + 1);
        }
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
            VERIFY_RESULT: 'success',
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
          outputs,
          comments: JSON.parse(readFileSync(stateFile, 'utf8')),
        };
      };

      // Case 1: status comment posted (#555), PR closed before re-check ->
      // Resolve PR skips build/agent AND publish-verify PATCH-finalizes #555.
      const closedAfterPost = runChain({ STUB_POST_STATE: 'CLOSED' });
      expect(closedAfterPost.outputs.decision).toBe('skip');
      expect(closedAfterPost.outputs.verdict).toBe('skipped');
      expect(closedAfterPost.comments).toHaveLength(1);
      expect(closedAfterPost.comments[0].body).not.toContain(
        'verify-state=running',
      );
      expect(closedAfterPost.comments[0].body).toContain('not run — skipped');

      // Case 2: status comment POST failed AND PR merged before re-check ->
      // Resolve PR still skips build/agent AND publish-verify stays silent on
      // the closed PR (0 stray comments).
      const postFailedAndMerged = runChain({
        STUB_FAIL_STATUS_POST: '1',
        STUB_POST_STATE: 'MERGED',
      });
      expect(postFailedAndMerged.outputs.decision).toBe('skip');
      expect(postFailedAndMerged.outputs.verdict).toBe('skipped');
      expect(postFailedAndMerged.comments).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
