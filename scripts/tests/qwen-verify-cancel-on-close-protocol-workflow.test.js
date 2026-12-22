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
// PR resolution moved to the trusted pre-flight (Batch 2 / #20562), so the
// registration interlock this suite drives lives in that workflow now.
const preflightDoc = parse(
  readFileSync('.github/workflows/qwen-verify-preflight.yml', 'utf8'),
);

describe('qwen-verify-cancel-on-close protocol', () => {
  it('executes the real cancel and finalize steps as one stateful protocol, protecting a later re-run and closing late-landing cancels', () => {
    const cancelScript = doc.jobs['cancel-verify'].steps[0].run;
    const finalizeScript = doc.jobs['cancel-verify'].steps[1].run;
    const execute = ({
      reRun = false,
      removeRunGuard = false,
      stuckDuringPoll = false,
      completesAfterPoll = false,
      removeStuckHandoff = false,
    } = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'verify-close-chain-'));
      try {
        const summary = join(dir, 'summary.md');
        const ids = join(dir, 'finalize-ids.txt');
        const patchLog = join(dir, 'patch.log');
        writeFileSync(patchLog, '');
        const sleepLog = join(dir, 'sleep.log');
        const receipt = join(dir, 'receipt.md');
        const runningBody = [
          '<!-- qwen-triage:verify -->',
          '<!-- qwen-triage:verify-state=running -->',
          '<!-- qwen-triage:verify-run=2001 -->',
          '',
          'verification in progress',
        ].join('\n');
        writeFileSync(receipt, runningBody);
        writeFileSync(
          join(dir, 'comments.json'),
          JSON.stringify([
            {
              id: 12,
              user: { login: 'qwen-code-review-bot' },
              body: runningBody,
            },
          ]),
        );
        for (const rid of ['1001', '2001']) {
          writeFileSync(join(dir, `status-${rid}`), 'in_progress');
        }
        writeFileSync(
          join(dir, 'gh'),
          `#!/usr/bin/env bash
all="$*"
dir="$(dirname "$0")"
if [[ "$all" == *"actions/runs/"*"/force-cancel"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/force-cancel.*#\\1#')"
  if [ -z "\${STUB_STUCK_DURING_POLL:-}" ]; then
    printf 'completed\\n' > "$dir/status-$rid"
  fi
  echo '{}'
  exit 0
fi
if [[ "$all" == *"actions/runs/"*"/cancel"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/cancel.*#\\1#')"
  printf '%s\\n' "$rid" >> "$dir/cancel.log"
  echo '{}'
  exit 0
fi
if [[ "$all" == *"actions/workflows/qwen-triage.yml/runs"* ]]; then
  case "$all" in
    *"status=in_progress"*) cat <<'JSON'
{"workflow_runs":[{"id":1001,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"2026-11-29T10:53:05Z","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]}]}
JSON
      ;;
    *) echo '{"workflow_runs":[]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"issues/comments/"* && "$all" == *"--method PATCH"* ]]; then
  cid="$(printf '%s' "$all" | sed -E 's#.*issues/comments/([0-9]+).*#\\1#')"
  for arg in "$@"; do
    case "$arg" in body=@*) cp "\${arg#body=@}" "$dir/receipt.md" ;; esac
  done
  printf '%s\\n' "$cid" >> "$dir/patch.log"
  echo '{}'
  exit 0
fi
if [[ "$all" == *"issues/comments/12"* ]]; then
  cat "$dir/receipt.md"
  exit 0
fi
if [[ "$all" == *"issues/42/comments"* ]]; then
  cat "$dir/comments.json"
  exit 0
fi
if [[ "$all" == *"actions/runs/"*"/jobs"* ]]; then
  echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"queued"}]}'
  exit 0
fi
if [[ "$all" == *"actions/runs/"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+).*#\\1#')"
  if [[ "$all" == *"--jq .status"* ]]; then
    cat "$dir/status-$rid"
  else
    echo "{\\"id\\":$rid,\\"event\\":\\"pull_request_target\\",\\"created_at\\":\\"2026-11-29T10:53:05Z\\",\\"path\\":\\".github/workflows/qwen-triage.yml\\",\\"status\\":\\"$(cat "$dir/status-$rid")\\"}"
  fi
  exit 0
fi
if [[ "$all" == *"pulls/42"* ]]; then
  echo closed
  exit 0
fi
exit 0
`,
          { mode: 0o755 },
        );
        writeFileSync(
          join(dir, 'sleep'),
          '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\nexit 0\n',
          { mode: 0o755 },
        );
        const env = {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GH_TOKEN: 'x',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_STEP_SUMMARY: summary,
          PR_NUMBER: '42',
          SOURCE1_ELIGIBLE: 'true',
          PR_HEAD_REPO: 'QwenLM/qwen-code',
          PR_CLOSED_AT: '2026-11-29T11:38:25Z',
          VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
          FINALIZE_IDS: ids,
          RUN_URL_BASE: 'https://github.com/QwenLM/qwen-code/actions/runs',
          SLEEP_LOG: sleepLog,
          ...(stuckDuringPoll ? { STUB_STUCK_DURING_POLL: '1' } : {}),
        };
        let step1 = cancelScript;
        if (removeStuckHandoff) {
          const anchor = [
            '      echo "Run ${rid} did not terminate after force-cancel; still not completed." >> "$GITHUB_STEP_SUMMARY"',
            '      # Still hand the id to finalize: if the cancel lands after the',
            "      # poll window, finalize's own `run_now == completed` check will",
            '      # close the receipt instead of stranding it; a genuinely live',
            '      # run is still left untouched by that same guard.',
            '      printf \'%s\\n\' "$rid" >> "$FINALIZE_IDS"',
          ].join('\n');
          expect(cancelScript.split(anchor)).toHaveLength(2);
          step1 = cancelScript.replace(
            anchor,
            '      echo "Run ${rid} did not terminate after force-cancel; still not completed." >> "$GITHUB_STEP_SUMMARY"',
          );
          expect(step1).not.toBe(cancelScript);
        }
        const cancelled = spawnSync('bash', ['-c', step1], {
          cwd: dir,
          env,
          encoding: 'utf8',
        });
        expect(cancelled.status, cancelled.stderr).toBe(
          stuckDuringPoll ? 1 : 0,
        );
        const recordedIds = readFileSync(ids, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean);
        let script = finalizeScript;
        if (removeRunGuard) {
          const anchor = '[ "$run_now" != \'completed\' ]';
          expect(finalizeScript.split(anchor)).toHaveLength(2);
          script = finalizeScript.replace(anchor, 'false');
          expect(script).not.toBe(finalizeScript);
        }
        if (reRun) writeFileSync(join(dir, 'status-2001'), 'in_progress');
        if (completesAfterPoll) {
          writeFileSync(join(dir, 'status-2001'), 'completed');
        }
        const finalized = spawnSync('bash', ['-c', script], {
          cwd: dir,
          env,
          encoding: 'utf8',
        });
        return {
          cancelStatus: cancelled.status,
          recordedIds,
          status: finalized.status,
          stdout: finalized.stdout,
          stderr: finalized.stderr,
          patches: readFileSync(patchLog, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean),
          body: readFileSync(receipt, 'utf8'),
          summary: readFileSync(summary, 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const terminated = execute();
    expect(terminated.recordedIds).toEqual(['1001', '2001']);
    expect(
      terminated.status,
      JSON.stringify({ stdout: terminated.stdout, stderr: terminated.stderr }),
    ).toBe(0);
    expect(terminated.patches).toEqual(['12']);
    expect(terminated.body).not.toContain('verify-state=running');
    expect(terminated.body).toContain('verify-run=2001');
    expect(terminated.summary).toContain('Finalized 1 running receipt(s)');

    const reRun = execute({ reRun: true });
    expect(reRun.status).toBe(1);
    expect(reRun.patches).toEqual([]);
    expect(reRun.body).toContain('verify-state=running');
    expect(reRun.summary).toContain('receipt 12 was not finalized');

    // Control arm: without the per-receipt TERMINATED check, the same real
    // two-step input splices a closed notice into the new attempt's receipt.
    const unsafe = execute({ reRun: true, removeRunGuard: true });
    expect(unsafe.status).toBe(0);
    expect(unsafe.patches).toEqual(['12']);
    expect(unsafe.body).not.toContain('verify-state=running');

    // R1-1 acceptance test: stays in_progress for all 12 poll probes (`stuck`),
    // then lands `completed` before Step 2 runs -> MUST be recorded in
    // FINALIZE_IDS and closed out by Step 2 instead of orphaned forever.
    const lateLanding = execute({
      stuckDuringPoll: true,
      completesAfterPoll: true,
    });
    expect(lateLanding.cancelStatus).toBe(1);
    expect(lateLanding.recordedIds).toEqual(['1001', '2001']);
    expect(lateLanding.status).toBe(0);
    expect(lateLanding.patches).toEqual(['12']);
    expect(lateLanding.body).not.toContain('verify-state=running');

    // R1-1 safety pair: stays in_progress through Step 2 as well -> recorded
    // in FINALIZE_IDS, yet Step 2's `run_now != completed` guard leaves its
    // live receipt intact and fails Step 2.
    const stillLiveAfterStuck = execute({
      stuckDuringPoll: true,
      completesAfterPoll: false,
    });
    expect(stillLiveAfterStuck.recordedIds).toEqual(['1001', '2001']);
    expect(stillLiveAfterStuck.status).toBe(1);
    expect(stillLiveAfterStuck.patches).toEqual([]);
    expect(stillLiveAfterStuck.body).toContain('verify-state=running');

    // R1-1 control arm: dropping the `stuck` hand-off strands receipt 12 even
    // though the run already terminated before Step 2 ran.
    const stranded = execute({
      stuckDuringPoll: true,
      completesAfterPoll: true,
      removeStuckHandoff: true,
    });
    expect(stranded.recordedIds).toEqual([]);
    expect(stranded.patches).toEqual([]);
    expect(stranded.body).toContain('verify-state=running');
  });

  // Dekker interlock regressions (P1 & P2-1):
  // - Comment POST must succeed (retried on transient failure) before build/agent.
  // - Post-registration state re-check must CONFIRM OPEN (fail closed on unreadable state).
  it('requires successful status registration and confirmed OPEN state before entering build/agent', () => {
    const resolveScript = preflightDoc.jobs.preflight.steps.find(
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
      writeFileSync(
        join(dir, 'sleep'),
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RUNNER_TEMP/sleeps"\n',
        { mode: 0o755 },
      );
      const runChain = (extraEnv = {}) => {
        writeFileSync(stateFile, '[]');
        writeFileSync(countsFile, '{}');
        const temp = mkdtempSync(join(dir, 'run-'));
        const out = join(temp, 'out');
        const sleeps = join(temp, 'sleeps');
        writeFileSync(sleeps, '');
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
          sleepArgs: readFileSync(sleeps, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean),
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
      expect(postFailedWhileOpen.sleepArgs).toEqual(['2', '2']);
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
      expect(stateUnreadable.sleepArgs).toEqual(['2', '2']);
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
  }, 60_000);
});
