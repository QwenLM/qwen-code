/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  doc,
  rawWorkflow,
  withSweepHarness,
} from './qwen-verify-cancel-on-close-fixtures.js';

const rawTriage = readFileSync('.github/workflows/qwen-triage.yml', 'utf8');
const triageDoc = parse(rawTriage);
const preflightDoc = parse(
  readFileSync('.github/workflows/qwen-verify-preflight.yml', 'utf8'),
);

describe('qwen-verify-cancel-on-close workflow', () => {
  it('is called on PR close with per-PR concurrency, minimal permissions, and no checkout', () => {
    expect(Object.keys(doc.on)).toEqual(['workflow_call']);
    expect(triageDoc.jobs['cancel-verify-on-close'].if).toBe(
      "github.event_name == 'pull_request_target' && github.event.action == 'closed'",
    );
    expect(doc.permissions).toEqual({});
    const job = doc.jobs['cancel-verify'];
    expect(job.concurrency).toEqual({
      group:
        'qwen-verify-cancel-on-close-${{ github.event.pull_request.number }}',
      'cancel-in-progress': false,
    });
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(20);
    expect(job.permissions).toEqual({
      actions: 'write',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(rawWorkflow).not.toContain('actions/checkout');
    // R1-2: the receipt is authored by the review bot, so the PATCH must
    // run on that bot's PAT — github.token would 403 on every receipt.
    expect(job.steps).toHaveLength(2);
    const fin = job.steps[1];
    expect(fin.name).toBe('Finalize running receipts for closed PR');
    expect(fin.if).toBe('always()');
    expect(fin.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(fin.env.PR_NUMBER).toBe('${{ github.event.pull_request.number }}');
    expect(fin.env.VERIFY_BOT_LOGIN).toBe(
      "${{ vars.REVIEW_BOT_LOGIN || 'qwen-code-review-bot' }}",
    );
    expect(fin.env.FINALIZE_IDS).toBe(
      '${{ runner.temp }}/verify-finalize-ids.txt',
    );
    expect(fin.env.RUN_URL_BASE).toBe(
      '${{ github.server_url }}/${{ github.repository }}/actions/runs',
    );
    expect(fin.run).not.toContain('${{');
    expect(job.steps[0].env.GH_TOKEN).toBe('${{ github.token }}');
    const step = job.steps[0];
    expect(step.run).not.toContain('${{');
    expect(step.env.FINALIZE_IDS).toBe(fin.env.FINALIZE_IDS);
    expect(step.env.PR_NUMBER).toBe('${{ github.event.pull_request.number }}');
    expect(step.env.PR_HEAD_REPO).toBeUndefined();
    expect(step.env.PR_HEAD_BRANCH).toBeUndefined();
    expect(step.env.SOURCE1_ELIGIBLE).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository',
    );
    expect(step.env.SOURCE1_ELIGIBLE).toContain(
      "github.event.pull_request.head.repo.owner.type == 'User'",
    );
    expect(step.env.SOURCE1_ELIGIBLE).toContain(
      'github.event.pull_request.head.repo.owner.login == github.event.pull_request.user.login',
    );
    expect(step.env.SOURCE1_ELIGIBLE).toContain(
      'github.event.pull_request.author_association',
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
    // R1-3: the finalize step is a THIRD parser of the receipt header.
    // Pin its grammar to the producer's markers so it cannot drift silently.
    const finRun = doc.jobs['cancel-verify'].steps[1].run;
    for (const marker of [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-state=running -->',
      'verify-run=',
    ]) {
      expect(finRun).toContain(marker);
    }
    expect(finRun).toContain('split("\\n\\n")[0] | split("\\n")');
    expect(finRun).toContain('(.body // "")');
    expect(finRun).toContain('.user.login == $bot');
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
    const verifyRun = preflightDoc.jobs.preflight.steps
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
    // The two publishers and this third parser's writer must be the SAME
    // GitHub identity, not merely two tokens that happen to have permission.
    expect(
      preflightDoc.jobs.preflight.steps.find((s) => s.id === 'pr').env.GH_TOKEN,
    ).toBe(doc.jobs['cancel-verify'].steps[1].env.GH_TOKEN);
    expect(
      triageDoc.jobs['publish-verify'].steps.find(
        (s) => s.name === 'Post verification report comment',
      ).env.GH_TOKEN,
    ).toBe(doc.jobs['cancel-verify'].steps[1].env.GH_TOKEN);
  });

  it('cancels push, redirected-PR, empty-PR, and comment runs while protecting reopened PRs and rejecting forgeries', () => {
    withSweepHarness((invoke, { cancel1019 }) => {
      // Same-repo closed PR. Pinned PR #42 candidates plus Source 2 comment
      // run 2001 are attempted (1002 deduped across statuses; 1019 retries 500;
      // 1014/46409969008 exhaust plain cancel and still read back completed;
      // 1006 returns 409 and reads back completed). 1020 is completed at
      // inspect and handed off directly to FINALIZE_IDS. 1012/1013 fail
      // inspect -> counted as failed (step exits 1).
      // Never attempted: triage-only 1003 (pinned #42, verify skipped), other
      // PR 1004/1011, near-miss #423 1015, commit-subject mention 1016, crafted
      // prefix 1017, unpinned legacy 1021/1022, unattributed 1005, unrelated
      // branch 1008, post-close 1009/2009, finalized 2002, forged 2003,
      // body-quoted 2004, ci.yml 2005.
      const sameRepo = invoke({}, 1);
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
        '46409969008',
        '46409969008',
        '46409969008',
        '2001',
      ]);
      expect(sameRepo.cancelledIds).not.toContain('1003');
      expect(sameRepo.summary).toContain(
        'cancelled 10 active verify run(s) (checked 16, skipped 4, failed 2)',
      );
      // R3-5: the cancel itself retries — 1019 fails once with 500 then lands.
      expect(readFileSync(cancel1019, 'utf8').trim().split('\n').length).toBe(
        2,
      );
      // A crafted prefix or legacy associations cannot impersonate the complete
      // run-name pin, even if its pull_requests mentions this PR.
      expect(sameRepo.cancelledIds).not.toContain('1017');
      expect(sameRepo.cancelledIds).toContain('1018');
      expect(sameRepo.cancelledIds).not.toContain('1021');
      expect(sameRepo.cancelledIds).not.toContain('1022');
      expect(sameRepo.stdout).toContain(
        '::warning::Could not inspect run 1013; skipping cancel.',
      );
      expect(sameRepo.stdout).toContain(
        '::warning::Could not inspect jobs for run 1012; skipping cancel.',
      );
      expect(sameRepo.stdout).toContain(
        '::notice::Plain cancel failed for run 1014 after retries',
      );
      expect(sameRepo.finalizeIds).toContain('1006');

      // Maintainer personal fork PR (SOURCE1_ELIGIBLE=true): scans pinned
      // pull_request_target runs and cancels both push runs and comment runs.
      const maintainerFork = invoke(
        { SOURCE1_ELIGIBLE: 'true', PR_HEAD_REPO: 'maintainer/qwen-code' },
        1,
      );
      expect(maintainerFork.runListCalled).toBe(true);
      expect(maintainerFork.cancelledIds).toEqual(sameRepo.cancelledIds);
      expect(maintainerFork.summary).toContain(
        'cancelled 10 active verify run(s)',
      );

      // External contributor or non-personal fork (SOURCE1_ELIGIBLE=false):
      // skips Source 1's four paginated run listings (never fails on listing
      // blips) and still cancels Source 2 comment run 2001.
      const externalFork = invoke({
        SOURCE1_ELIGIBLE: 'false',
        PR_HEAD_REPO: 'external-user/qwen-code',
      });
      expect(externalFork.runListCalled).toBe(false);
      expect(externalFork.cancelledIds).toEqual(['2001']);
      expect(externalFork.summary).toContain(
        'cancelled 1 active verify run(s)',
      );

      // Delayed close job arriving AFTER the PR was reopened / unreadable state /
      // unexpected non-enum HTTP-200 body (e.g. proxy HTML).
      for (const state of ['open', 'fail', '<html>proxy</html>']) {
        const reopened = invoke(
          { STUB_PR_STATE: state },
          state === 'open' ? 0 : 1,
        );
        expect(reopened.cancelledIds, `state=${state}`).toEqual([]);
        expect(reopened.runListCalled, `state=${state}`).toBe(false);
        if (state !== 'open') {
          expect(reopened.summary, `state=${state}`).not.toContain(
            'no longer closed',
          );
        }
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
        const failedList = invoke({ STUB_EMPTY: '1', ...failEnv }, 1);
        expect(failedList.cancelledIds).toEqual([]);
        expect(failedList.summary).toContain('lookup incomplete');
        expect(failedList.summary).toContain('Warning: failed to list');
        expect(failedList.summary).not.toContain(
          'No active verify runs found for closed PR #42',
        );
      }

      // No bot login: comment attribution never ran, so a zero-candidate
      // sweep must not be reported as a complete lookup either.
      const noBot = invoke({ STUB_EMPTY: '1', VERIFY_BOT_LOGIN: '' }, 1);
      expect(noBot.cancelledIds).toEqual([]);
      expect(noBot.summary).toContain('lookup incomplete');
      expect(noBot.summary).not.toContain(
        'No active verify runs found for closed PR #42',
      );

      // Non-empty drifted REVIEW_BOT_LOGIN: never trust/cancel another author's
      // comments (anti-forgery), never exit 1 on untrusted comments (anti-DoS),
      // yet do NOT falsely report "No active verify runs found" when running
      // marker comments exist under another author.
      const driftedBot = invoke({
        STUB_EMPTY_RUNS: '1',
        VERIFY_BOT_LOGIN: 'wrong-bot-name',
      });
      expect(driftedBot.cancelledIds).toEqual([]);
      expect(driftedBot.stdout).toContain(
        '::notice::Found verify-state=running',
      );
      expect(driftedBot.stdout).toContain('qwen-code-review-bot');
      expect(driftedBot.summary).not.toContain(
        'No active verify runs found for closed PR #42',
      );
      expect(driftedBot.summary).toContain('did not match VERIFY_BOT_LOGIN');

      // Two same-repo PRs share `feat/my-pr`, so GitHub lists BOTH numbers on
      // unpinned/redirected runs. Closing PR 43 must match NONE of PR 42's
      // pinned runs and NONE of the unpinned legacy runs (1021/1022).
      const otherPr = invoke({ PR_NUMBER: '43' });
      expect(otherPr.cancelledIds).toEqual([]);
      expect(otherPr.summary).toContain(
        'No active verify runs found for closed PR #43',
      );

      // Step 1 read resilience: transient 502s on run listing, comment listing,
      // run inspect, and jobs inspect are retried, not fatal; a rate-limited
      // PR state read uses the 20 s backoff; multi-page CRLF comment listings
      // still extract Source 2 candidates from page 2.
      const listRunsBlip = invoke({ STUB_LIST_RUNS_BLIP_ONCE: '1' }, 1);
      expect(listRunsBlip.cancelledIds).toEqual(sameRepo.cancelledIds);
      const listCommentsBlip = invoke({
        STUB_EMPTY_RUNS: '1',
        STUB_LIST_COMMENTS_BLIP_ONCE: '1',
      });
      expect(listCommentsBlip.cancelledIds).toEqual(['2001']);
      const multiPageSource2 = invoke({
        STUB_EMPTY_RUNS: '1',
        STUB_MULTIPAGE_COMMENTS: '1',
      });
      expect(multiPageSource2.cancelledIds).toEqual(['2001']);
      const inspectRunBlip = invoke({ STUB_INSPECT_RUN_BLIP_ONCE: '1' }, 1);
      expect(inspectRunBlip.cancelledIds).toContain('1001');
      const inspectJobsBlip = invoke({ STUB_INSPECT_JOBS_BLIP_ONCE: '1' }, 1);
      expect(inspectJobsBlip.cancelledIds).toContain('1001');
      const stateRateLimited = invoke({
        STUB_EMPTY_RUNS: '1',
        STUB_STATE_RATE_LIMIT_ONCE: '1',
      });
      expect(stateRateLimited.cancelledIds).toEqual(['2001']);
      expect(stateRateLimited.sleepArgs).toContain('20');

      // R2-4: one transient 5xx on the live-state read must be retried, not
      // reported as "the PR was reopened".
      const blip = invoke({ STUB_STATE_FAIL_ONCE: '1' }, 1);
      expect(blip.cancelledIds).toEqual(sameRepo.cancelledIds);
      expect(blip.stateCalls).toBeGreaterThan(1);
      expect(blip.summary).not.toContain('no longer closed');

      // R2-4: an unreadable state is annotated, never passed off as a fact.
      const unreadable = invoke({ STUB_PR_STATE: 'fail' }, 1);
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
      const midUnreadable = invoke({ STUB_STATE_FAIL_AFTER_FIRST: '1' }, 1);
      expect(midUnreadable.cancelledIds).toEqual([]);
      expect(midUnreadable.stdout).toContain(
        '::warning::Could not confirm PR #42 state before cancelling run',
      );
      expect(midUnreadable.summary).not.toContain('reopened while cancelling');
      expect(midUnreadable.stateCalls).toBeGreaterThan(6);

      // Plain failures still get a read-back; when it already says completed,
      // an unnecessary force-cancel must NOT be sent. needs_force separately
      // proves that the same failed requests do escalate while still live.
      expect(sameRepo.forcedIds).toEqual([]);

      // Attempted cancels (and 1020, already completed at inspect) are handed
      // off to FINALIZE_IDS; Step 2's own `run_now == completed` gate decides
      // whether each receipt may actually be PATCHed.
      expect(sameRepo.finalizeIds).toEqual([
        '1001',
        '1002',
        '1014',
        '1006',
        '1007',
        '1010',
        '1018',
        '1019',
        '1020',
        '46409969008',
        '2001',
      ]);
      expect(sameRepo.stdout).not.toContain(
        'Run 46409969008 already finished or cancelled (HTTP 409).',
      );
      // R3-2: 1020 is `completed` at inspect, so it reaches FINALIZE_IDS
      // through the hand-off, not through a cancel. Deleting that append reds.
      expect(sameRepo.finalizeIds).toContain('1020');
      // R1-8 regression: a PR reopened mid-sweep breaks the loop. Nothing
      // may be recorded — those rounds are alive and their receipts are the
      // only way a later close can find them.
      expect(midReopen.finalizeIds).toEqual([]);
      // 1020 was already completed at inspect, so its receipt is handed off
      // before the per-candidate state read — a terminated round is finalizable
      // regardless of whether the PR state could be confirmed.
      expect(midUnreadable.finalizeIds).toEqual(['1020']);
      // The sweep itself never PATCHes: it runs on github.token, which
      // cannot edit the review bot's comment.
      expect(sameRepo.patchedIds).toEqual([]);

      // Malformed / empty PR_NUMBER must refuse without any cancel call.
      const bad = invoke({ PR_NUMBER: '42; rm -rf /' }, 1);
      expect(bad.cancelledIds).toEqual([]);
      expect(bad.runListCalled).toBe(false);
    });
  });

  it('escalates unlanded cancels to force-cancel and polls to completion across transient errors', () => {
    withSweepHarness((invoke) => {
      // An accepted cancel is not evidence. When the run has not
      // terminated, escalate to force-cancel and only then count it.
      const needsForce = invoke({ STUB_RUN_STATUS_MODE: 'needs_force' }, 1);
      // Accepted plain cancels and failed/409 attempts all share the same
      // confirmation path, without duplicate force attempts.
      expect(needsForce.forcedIds).toEqual([
        '1001',
        '1002',
        '1014',
        '1006',
        '1007',
        '1010',
        '1018',
        '1019',
        '46409969008',
        '2001',
      ]);
      expect(needsForce.summary).toContain('cancelled 10 active verify run(s)');
      expect(needsForce.summary).not.toContain('did not terminate');

      // R2-1: one transient 502 on the escalation must not abandon it.
      const forceBlipArm = invoke(
        {
          STUB_RUN_STATUS_MODE: 'needs_force',
          STUB_FORCE_BLIP: '1',
        },
        1,
      );
      expect(forceBlipArm.summary).toContain(
        'cancelled 10 active verify run(s)',
      );
      expect(forceBlipArm.stdout).not.toContain('force-cancel was REFUSED');
      expect(forceBlipArm.stdout).not.toContain(
        'force-cancel failed after retries',
      );
      expect(forceBlipArm.finalizeIds).toContain('1001');

      // R2-4: a 409 on force means the run ALREADY finished — break out of the
      // retry ladder immediately (1 attempt, not 3) and let read-back confirm.
      const force409 = invoke(
        {
          STUB_RUN_STATUS_MODE: 'force409',
          STUB_FORCE_409: '1',
        },
        1,
      );
      expect(
        force409.forceAttempts.filter((rid) => rid === '1001'),
      ).toHaveLength(1);
      expect(force409.statusReads.filter((rid) => rid === '1001').length).toBe(
        2,
      );
      expect(force409.sleepArgs).toContain('5');
      expect(force409.summary).toContain('cancelled 10 active verify run(s)');
      expect(force409.stdout).not.toContain('force-cancel was REFUSED');

      // R3-4: a refused escalation must NOT abandon the poll — the accepted
      // plain cancel can still land, and only the read-back is evidence.
      const refusedButLands = invoke(
        {
          STUB_RUN_STATUS_MODE: 'late_land',
          STUB_FORCE_REFUSE: '1',
        },
        1,
      );
      expect(refusedButLands.summary).toContain(
        'cancelled 10 active verify run(s)',
      );
      expect(refusedButLands.finalizeIds).toContain('1001');

      // R3-2: a landing after more than two probes must still count; a 10 s
      // deadline would mis-grade a 25 s landing as stuck. Force-cancel must
      // still have been POSTed exactly ONCE per run (`if [ "$probe" = 1 ]`).
      const lateLand = invoke({ STUB_RUN_STATUS_MODE: 'late_land' }, 1);
      expect(lateLand.summary).toContain('cancelled 10 active verify run(s)');
      expect(lateLand.summary).not.toContain('did not terminate');
      expect(lateLand.forceAttempts.filter((id) => id === '1001')).toHaveLength(
        1,
      );
      expect(lateLand.forceAttempts).toHaveLength(10);
      expect(lateLand.statusReads.filter((rid) => rid === '1001').length).toBe(
        5,
      );
      expect(lateLand.sleepArgs).toContain('5');

      // R4-2: a 403 secondary RATE LIMIT is throttling, not permission
      // refusal: the bounded ladder must reach a later successful attempt.
      const limited = invoke(
        {
          STUB_RUN_STATUS_MODE: 'needs_force',
          STUB_FORCE_LIMIT: '1',
        },
        1,
      );
      expect(limited.summary).toContain('cancelled 10 active verify run(s)');
      expect(limited.stdout).not.toContain('force-cancel was REFUSED');
      expect(limited.finalizeIds).toContain('1001');
      const plainLimited = invoke(
        {
          STUB_RUN_STATUS_MODE: 'needs_force',
          STUB_PLAIN_RATE_LIMIT_ALWAYS: '1',
        },
        1,
      );
      expect(
        plainLimited.cancelledIds.filter((rid) => rid === '2001'),
      ).toHaveLength(3);
      expect(plainLimited.forcedIds).toContain('2001');
      expect(plainLimited.finalizeIds).toContain('2001');
      expect(plainLimited.sleepArgs.filter((arg) => arg === '20')).toHaveLength(
        2,
      );
      const live409 = invoke({ STUB_RUN_STATUS_MODE: 'gone_live' }, 1);
      expect(live409.forcedIds).toContain('1006');
      expect(live409.finalizeIds).toContain('1006');

      // R4-4: the gone read-back retries; one transient 502 must not erase
      // a hand-cancelled round's receipt.
      const goneBlip = invoke({ STUB_RUN_STATUS_MODE: 'gone_blip' }, 1);
      expect(goneBlip.statusReads.filter((rid) => rid === '1006').length).toBe(
        2,
      );
      expect(goneBlip.finalizeIds).toContain('1006');
      expect(goneBlip.stdout).not.toContain('not recording it as ended');
    });
  });
});
