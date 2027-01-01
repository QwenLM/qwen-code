/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  workflow,
  issueWorkflow,
  allAutofixWorkflows,
  designDoc,
  firstDownloadStep,
  pushAndReportScript,
  routeStep,
  routeJob,
  reviewScanJob,
  issueAutofixJob,
  reviewAddressJob,
  publishPrStep,
  workflowWithScripts,
  reviewAddressReportStep,
  findCandidateIssuesStep,
  claimIssueStep,
  prepareBranchAndFeedbackStep,
  normalizedIcFetch,
  hasGnuDate,
  stepCapsOf,
} from './qwen-autofix-fixtures.js';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  chmodSync,
  existsSync,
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

describe('qwen-autofix workflow', () => {
  it('keeps ECS issue autofix limited to forced and ready-for-agent issues', () => {
    expect(findCandidateIssuesStep).toContain('autofixTier');
    expect(findCandidateIssuesStep).toContain('autofixTier: 0');
    expect(findCandidateIssuesStep).toContain('autofixTier: 1');
    expect(allAutofixWorkflows).not.toContain('autofixTier: 2');
    expect(allAutofixWorkflows).not.toContain('Tier 2 — unattended bugs');
    expect(allAutofixWorkflows).not.toContain('filter_unattended_candidates()');
    expect(allAutofixWorkflows).not.toContain('refresh_issue_comments()');
    expect(allAutofixWorkflows).not.toContain(
      'created:${MAX_CREATED}..${MIN_CREATED}',
    );
    expect(allAutofixWorkflows).not.toContain(
      'label:${BUG_LABEL} -label:${READY_FOR_AGENT_LABEL}',
    );
    expect(allAutofixWorkflows).not.toContain('tier2.with-tier.json');
    expect(allAutofixWorkflows).not.toContain('tier2-scan.json');
    // Forced issues must still honor the autofix skip/in-progress exclusion.
    expect(findCandidateIssuesStep).toContain(
      'any(. == "autofix/skip" or . == "autofix/in-progress")',
    );
    expect(findCandidateIssuesStep).toContain(
      '--search "is:open is:issue label:${READY_FOR_AGENT_LABEL} label:${AUTOFIX_APPROVED_LABEL} ${AUTOFIX_ISSUE_EXCLUDES}"',
    );
    expect(findCandidateIssuesStep).toContain(
      '.[0:10] | map(. + {autofixTier: 1})',
    );
  });

  it('carries no patch-artifact stray quotes on shell keywords', () => {
    // A trailing '"' after a lone fi/done/esac balances against the NEXT
    // quote in the script, so bash -n stays green while runtime semantics
    // are scrambled — pin the artifact class directly.
    expect(allAutofixWorkflows).not.toMatch(/^\s*(fi|done|esac)"\s*$/m);
  });

  it('keeps the recovery clone byte-identical to the original workflow', () => {
    // The recovery clone is a byte-identical copy of qwen-autofix.yml under
    // a new path (its header names its deletion condition), except two
    // comment blocks: its own RECOVERY CLONE header and the original's
    // entity-specific no-op re-parse touch. It stages and executes the SAME
    // shared gate script, so a consumer update to one file (the gate's
    // handoff outcomes) must land in BOTH — drift once made the live clone
    // fail rounds the gate deliberately ended green.
    const recoveryPath = '.github/workflows/qwen-autofix-recovery.yml';
    if (!existsSync(recoveryPath)) return; // its deletion condition was met
    const recovery = readFileSync(recoveryPath, 'utf8');
    const stripCloneHeader = (t) =>
      t.replace(/^# RECOVERY CLONE[\s\S]*?^#\n/m, '');
    const stripNoOpTouch = (t) =>
      t.replace(/^# 2026-08-19: no-op comment[\s\S]*?~12 hours\.\n/m, '');
    expect(stripCloneHeader(recovery)).toBe(stripNoOpTouch(workflow));
  });

  it('keeps the prepare-branch-and-feedback run block bash-parseable', () => {
    // The deferred-feedback echo sits inside a double-quoted string, where the
    // '"'"' idiom is a literal apostrophe followed by a string CLOSER rather
    // than an embedded quote — a parse-time syntax error that aborts the step
    // for every run while the jq-filter tests (which never run the echo lines)
    // stay green. bash -n the whole run block so a future quoting regression in
    // this step fails CI instead of breaking every autofix run.
    const runBlock =
      prepareBranchAndFeedbackStep.match(/run: \|-\n([\s\S]*)$/)?.[1];
    expect(runBlock).toBeTruthy();
    const res = spawnSync('bash', ['-n'], {
      encoding: 'utf8',
      input: runBlock.replace(/^ {10}/gm, ''),
    });
    // Surface bash's syntax error on failure, not just `expected 2 to be 0`:
    // this test exists precisely to diagnose quoting breakage.
    expect({ status: res.status, stderr: res.stderr }).toEqual({
      status: 0,
      stderr: '',
    });
  });

  it('runs scheduled autofix as a 10-minute multi-target fan-out worker', () => {
    expect(workflow).toContain("cron: '*/10 * * * *'");
    expect(workflow).not.toContain("cron: '0 0,12 * * *'");
    expect(workflow).not.toContain("cron: '0 4,8,16,20 * * *'");
    expect(workflow).toContain(
      "pull_request_review:\n    types:\n      - 'submitted'",
    );
    expect(workflow).toContain(
      'AUTOFIX_BOT: "${{ vars.AUTOFIX_BOT_LOGIN || \'qwen-code-dev-bot\' }}"',
    );
    // The round budgets are tuning knobs; what must hold is their ORDERING.
    // Asserting the literal numbers only detected edits — it would not catch
    // a cap that stopped binding, which is the failure that matters.
    const num = (key) =>
      Number(workflow.match(new RegExp(`\\b${key}: '(\\d+)'`))?.[1]);
    const strictRounds = num('MAX_ROUNDS');
    const takeoverRounds = num('TAKEOVER_MAX_ROUNDS');
    const authRounds = num('API_AUTH_MAX_ROUNDS');
    // A strict cap at or above the takeover cap makes the takeover label a
    // no-op; an auth sub-cap at or above the strict cap stops short-circuiting
    // the retries only a maintainer can fix, which is what it exists for.
    expect(strictRounds).toBeGreaterThan(0);
    expect(strictRounds).toBeLessThan(takeoverRounds);
    expect(authRounds).toBeGreaterThan(0);
    expect(authRounds).toBeLessThan(strictRounds);
    expect(workflow).toContain("MAX_OPEN_AUTOFIX_PRS: '5'");
    expect(reviewScanJob).toContain('isCrossRepository');
    expect(reviewScanJob).toContain('Forced PR #${FORCED_PR} rejected:');
    expect(reviewScanJob).toContain('forced_admission_reason');
    // Candidates fail CLOSED on the fork field, matching the forced path
    // and the NOTE that documents the jq // false trap.
    expect(reviewScanJob).toContain('select(.isCrossRepository == false)');
    // Fan-out: one scan emits EVERY eligible PR (no single-target break). The
    // address matrix's max-parallel bounds simultaneity and per-PR concurrency
    // groups prevent duplicate same-PR runs; a single-target break starved
    // older PRs for hours whenever cron ticks were sparse.
    expect(reviewScanJob).not.toContain('break # one PR per scheduled scan');
    expect(reviewScanJob).toContain('Fan out: emit EVERY eligible PR');
    // A simultaneity bound must exist — without one, a backlog opens an agent
    // run per selected PR at once. The VALUE is a tuning knob; the invariant
    // that it exists AND still binds below MAX_TARGETS_PER_SCAN is pinned by
    // 'bounds fleet-wide simultaneity below the per-scan target budget'.
    // Asserting the literal number here only detected edits, not breakage.
    expect(workflow).toMatch(
      /max-parallel: '\$\{\{ fromJSON\(vars\.QWEN_AUTOFIX_MAX_PARALLEL \|\| \d+\) \}\}'/,
    );
    // Pathological-backlog bound: the budget BREAKS the candidate loop (so it
    // bounds runtime and API usage, not just matrix size), the deferral is
    // LOGGED, and the next scan picks up the remainder.
    // Operator-tunable via a repository variable so the loop can be re-sized
    // as the takeover pool grows without a code change; the literal is the
    // fallback. Both halves are asserted so the knob cannot silently lose
    // either its variable or its default.
    expect(workflow).toMatch(
      /MAX_TARGETS_PER_SCAN: '\$\{\{ vars\.QWEN_AUTOFIX_MAX_TARGETS_PER_SCAN \|\| \d+ \}\}'/,
    );
    expect(reviewScanJob).toContain(
      'deferring the remaining candidates to the next scan',
    );
    expect(reviewScanJob).toMatch(
      /target budget \(\$\{MAX_TARGETS_PER_SCAN\}\) reached[\s\S]{0,120}break/,
    );
    // Fanned-out matrices hold QUEUED jobs past a tick and schedule/dispatch
    // runs never appear in the PR's checks — the scan must skip PRs whose
    // review-address is already running or queued in any live autofix run.
    expect(reviewScanJob).toContain(
      'review-address already in flight or queued — skipping',
    );
    // The live-run listing filters status SERVER-side (in_progress + queued
    // + pending union): a client-side filter over the N newest runs loses a
    // long-lived fanned-out run once cron traffic pushes it past the window,
    // and its queued PRs silently stop looking busy. 'pending' is part of the
    // union because GitHub reports a run neither queued nor in_progress while
    // its jobs wait on concurrency groups (#9596).
    expect(reviewScanJob).toContain(
      'for LIVE_STATUS in in_progress queued pending',
    );
    // The union calls the runs API directly, not `gh run list --status`: gh
    // validates that flag against a client-side allow-list that rejects
    // 'pending' before 2.65.0, so a runner whose gh lags the hosted images
    // would exit 1 and silently fail-close EVERY scan; the API filter is
    // server-side on every gh version. The jq filter must read the REST
    // envelope's `id` — the gh-CLI `databaseId` field does not exist in the
    // API payload, and an empty read would silently un-busy every scan.
    expect(reviewScanJob).toContain(
      'gh api "repos/${REPO}/actions/workflows/${AUTOFIX_WORKFLOW}/runs?status=${LIVE_STATUS}&per_page=50"',
    );
    expect(reviewScanJob).toContain(
      'for AUTOFIX_WORKFLOW in qwen-autofix.yml qwen-autofix-pr.yml',
    );
    expect(reviewScanJob).toContain("--jq '.workflow_runs[].id'");
    expect(reviewScanJob).not.toContain('.workflow_runs[].databaseId');
    expect(reviewScanJob).not.toContain(
      'gh run list --repo "${REPO}" --workflow qwen-autofix.yml',
    );
    expect(reviewScanJob).not.toContain('--limit 15');
    // The busy-set cannot see a sibling scan that has not yet emitted its
    // matrix, so review-address REVALIDATES the watermark against LIVE
    // markers before doing work: the per-PR address group serializes
    // duplicates, so the later one reliably sees the first one's marker and
    // discards itself — no agent run, no marker, no comment.
    expect(prepareBranchAndFeedbackStep).toContain('LIVE_EVAL_WM');
    expect(prepareBranchAndFeedbackStep).toContain('stale duplicate target');
    // Addressing, the first verification, the final verdict, and both status
    // comment steps discard stale targets. The repair is gated by the first
    // verdict, so it cannot start for a stale target.
    expect(
      workflow.split("steps.prepare.outputs.stale != 'true'").length - 1,
    ).toBe(5);
    expect(reviewScanJob).toContain(
      'capture("^(autofix / )?review-address \\\\((?<pr>[0-9]+),")',
    );
    expect(reviewScanJob).toContain('statusCheckRollup');
    expect(reviewScanJob).toContain('HAS_PENDING_CHECKS');
    expect(reviewScanJob).toContain('N_FAILED_CHECKS');
    expect(reviewScanJob).toContain('.status // .state // ""');
    expect(reviewScanJob).toContain('.conclusion // .state // ""');
    expect(reviewScanJob).toContain('.workflowName // ""');
    expect(reviewScanJob).toContain('startswith("review-address")');
    // Every failed-check selector must guard against the loop reading its OWN
    // runs as feedback about the PR. Most selectors carry the review-address
    // carve-out; the stale-base selector instead excludes ALL Qwen Autofix
    // checks (no carve-out), which is strictly narrower, and the conflict-
    // park wake filter excludes the loop's whole FLEET by name (wider
    // still). Assert PER SELECTOR that its own text carries one guard or
    // another — a global count is vacuous here because `!= "Qwen Autofix"`
    // is a substring of the carve-out expression, so every carve-out
    // selector increments BOTH counters and a guardless selector slips
    // through (proven by A/B mutation).
    const scanCheckSelectors =
      reviewScanJob.match(/IN\("(?:FAILURE|QUEUED)"/g) ?? [];
    expect(scanCheckSelectors.length).toBeGreaterThanOrEqual(3);
    const guardlessSelectors = reviewScanJob
      .split(/(?=IN\("(?:FAILURE|QUEUED)")/)
      .slice(1)
      .filter((seg) => {
        const sel = seg.slice(0, 400);
        return (
          !/startswith\("review-address"\)/.test(sel) &&
          !/!= "Qwen Autofix"/.test(sel) &&
          !/IN\("Qwen Autofix"/.test(sel) &&
          // The wake filter excludes the loop's fleet through the shared
          // env list now (R27-23) — the reference IS the guard.
          !/IN\(\$looplanes\[\]\)/.test(sel) &&
          // The review-in-flight gate (#8888) selects BY NAME for the LLM
          // review check — a liveness probe, not a feedback selector, so it
          // needs neither the review-address carve-out nor the workflow guard.
          !/== "review-pr"/.test(sel)
        );
      });
    expect(guardlessSelectors).toEqual([]);
    expect(reviewScanJob).toContain('"${N_FAILED_CHECKS}" -eq 0');
    expect(reviewScanJob).toContain('${N_FAILED_CHECKS} failed check(s) new');
    expect(reviewScanJob).toContain('.completedAt // .updatedAt // ""');
    expect(reviewScanJob.indexOf('EFF_WM="${EVAL_WM}"')).toBeLessThan(
      reviewScanJob.indexOf('N_FAILED_CHECKS='),
    );
    // The else-branch floor is the behavioral change: fall back to the immutable
    // CREATED_WM, never the mutable head commit date (PUSH_WM) that buried feedback.
    expect(reviewScanJob).toContain('EFF_WM="${CREATED_WM}"');
    expect(reviewScanJob).toContain('echo "targets=[]" >> "${GITHUB_OUTPUT}"');
    expect(reviewScanJob).toContain('active checks in flight; skipping until');
    // Two staleness tiers: the general bound stays tight so a hung non-autofix
    // check ages out promptly; only review-address (up to its 465-minute
    // self-hosted job cap) gets the long bound, so an active round is never
    // aged out mid-flight.
    expect(reviewScanJob).toContain('PENDING_STALE_MIN=375');
    expect(reviewScanJob).toContain('PENDING_LONG_STALE_MIN=495');
    // The long cutoff must be DERIVED from the long constant: a copy-paste
    // slip feeding it PENDING_STALE_MIN collapses the tiers in production
    // while every constant pin and every literal-injecting replay stays
    // green. Pin the line, then execute both derivations and require the
    // timestamps to differ by the constants' gap within one second.
    expect(reviewScanJob).toContain(
      'PENDING_LONG_CUTOFF="$(date -u -d "${PENDING_LONG_STALE_MIN} minutes ago"',
    );
    const derivLines = reviewScanJob.match(
      /PENDING_CUTOFF="\$\(date[^\n]*\n\s*PENDING_LONG_CUTOFF="\$\(date[^\n]*\n/,
    )?.[0];
    expect(derivLines, 'staleness cutoff derivation lines').toBeTruthy();
    // Execute the derivations only where GNU date parses the relative
    // string (see hasGnuDate): on a BSD-date host the spawn yields empty
    // timestamps and the gap reads NaN — a host artifact the Linux runner
    // can never hit. The text pins above still hold on every host.
    if (hasGnuDate) {
      const staleMinConst = reviewScanJob.match(/PENDING_STALE_MIN=(\d+)/)?.[1];
      const longMinConst = reviewScanJob.match(
        /PENDING_LONG_STALE_MIN=(\d+)/,
      )?.[1];
      const derivOut = execFileSync(
        'bash',
        [
          '-c',
          `${derivLines}\nprintf '%s %s' "$PENDING_CUTOFF" "$PENDING_LONG_CUTOFF"`,
        ],
        {
          env: {
            ...process.env,
            PENDING_STALE_MIN: staleMinConst,
            PENDING_LONG_STALE_MIN: longMinConst,
          },
          encoding: 'utf8',
        },
      )
        .trim()
        .split(' ');
      // Each cutoff is a separate `date` invocation truncated to whole
      // seconds, so a pair straddling a second boundary yields a gap one
      // second short; compare in seconds with a one-second tolerance.
      const derivGapSec =
        (new Date(derivOut[0]).getTime() - new Date(derivOut[1]).getTime()) /
        1000;
      const expectedGapSec =
        (Number(longMinConst) - Number(staleMinConst)) * 60;
      expect(Math.abs(derivGapSec - expectedGapSec)).toBeLessThanOrEqual(1);
    }
    // The staleness filter itself, including the comparison operator: a check only
    // blocks if its start is newer than its row's cutoff. Asserting `> $rowcut`
    // too means a flipped comparison (which would age out live checks →
    // double-processing) is caught, not just a removed constant. The tier
    // binding is pinned beside it: dropping it would silently apply one
    // cutoff to every check again.
    expect(reviewScanJob).toContain('.startedAt // $rowcut) > $rowcut');
    expect(reviewScanJob).toContain(
      'startswith("review-address")) then $cut_long else $cut end) as $rowcut',
    );
    // Round is the max across markers so a terminal handoff marker is honored
    // regardless of its timestamp; the fallback is the window's SEED (0 unless
    // '@qwen-code /takeover from N' anchored this window at N), never a
    // hardcoded 0.
    expect(reviewScanJob).toContain('map(.round) | max // $start');
    // Never fall back to the mutable head commit date for the pre-first-eval
    // floor (a base-sync HEAD would recreate feedback burial); use the immutable
    // createdAt, or an empty floor if the metadata query failed.
    expect(reviewScanJob).not.toContain('commit.committer.date');
    expect(reviewScanJob).toContain('.createdAt // ""');
    // A failed metadata fetch (empty branch) must skip the candidate, not fall
    // through to an address job that fails on `git checkout -B "" origin/`.
    expect(reviewScanJob).toContain('could not fetch PR metadata');
  });

  it('does not block the feedback gate on the LLM review check', () => {
    // The gate waits for checks so a FAILED one can be read as feedback. The
    // LLM review's conclusion carries nothing the loop acts on — its output is
    // a review, delivered by the pull_request_review trigger — so waiting for
    // it only hid the PR for a median 49 minutes per round (p90 123, max 158,
    // measured over 32 completed runs).
    const nonBlocking = JSON.parse(
      workflow.match(/NON_BLOCKING_CHECKS: '(\[[^\n]*\])'/)?.[1] ?? 'null',
    );
    expect(nonBlocking).toEqual([
      'review-pr',
      'PR lifecycle review / review-pr',
    ]);
    const reviewWorkflow = readFileSync(
      '.github/workflows/qwen-code-pr-review.yml',
      'utf8',
    );
    expect(reviewWorkflow.split('\n')[0]).toBe(
      "name: '🧐 Qwen Pull Request Review'",
    );
    expect(reviewWorkflow).toContain('\n  review-pr:\n');
    expect(readFileSync('.github/workflows/qwen-triage.yml', 'utf8')).toContain(
      "name: 'PR lifecycle review'",
    );

    // Replay the REAL extracted filter over a rollup fixture.
    const filter = reviewScanJob.match(
      /HAS_PENDING_CHECKS="\$\(jq -r[\s\S]*?<<< "\$\{CHECKS_JSON\}"\)"/,
    )?.[0];
    expect(filter).toBeTruthy();
    const run = (checks) =>
      execFileSync(
        'bash',
        [
          '-c',
          `CHECKS_JSON='${JSON.stringify(checks)}'\n${filter}\nprintf '%s' "$HAS_PENDING_CHECKS"`,
        ],
        {
          env: {
            ...process.env,
            PENDING_CUTOFF: '2026-07-21T00:00:00Z',
            // 120 minutes earlier, mirroring 495 - 375 in production.
            PENDING_LONG_CUTOFF: '2026-07-20T22:00:00Z',
            NON_BLOCKING_CHECKS: JSON.stringify(nonBlocking),
            DISPATCH_STATUS_CONTEXT: 'qwen-autofix/dispatch-pending',
          },
          encoding: 'utf8',
        },
      );
    const started = '2026-07-21T09:00:00Z';
    const llm = {
      name: 'review-pr',
      workflowName: '🧐 Qwen Pull Request Review',
      status: 'IN_PROGRESS',
      startedAt: started,
    };
    const build = {
      name: 'Test (ubuntu-latest, Node 22.x)',
      workflowName: 'CI',
      status: 'IN_PROGRESS',
      startedAt: started,
    };
    // The LLM review alone no longer blocks…
    expect(run([llm])).toBe('false');
    expect(
      run([
        {
          ...llm,
          name: 'PR lifecycle review / review-pr',
          workflowName: 'Qwen Triage',
        },
      ]),
    ).toBe('false');
    // …but a real correctness check still does, alone or alongside it — a
    // failed build IS feedback, so the gate must not race it.
    expect(run([build])).toBe('true');
    expect(run([llm, build])).toBe('true');
    // Unchanged: the branch-mutating sibling in the same workflow still blocks.
    expect(run([{ ...llm, name: 'resolve-pr' }])).toBe('true');
  });

  it('holds a round while review-pr is in flight on the head (#8888)', () => {
    // Every head mutation the scan can make (a stale-base update-branch, an
    // address push) is a synchronize event that cancels the in-flight review
    // via qwen-code-pr-review.yml's cancel-in-progress, discarding up to ~3h
    // of review work — the self-reinforcing cancellation loop of PR #8830.
    // The gate skips the PR entirely while review-pr is live on its head; the
    // watermark is not advanced on the skip, so the feedback stays visible.
    // It is deliberately separate from HAS_PENDING_CHECKS (no aging out, no
    // NON_BLOCKING_CHECKS revert — that would re-block on the conclusion and
    // reintroduce #7416's wait).
    expect(reviewScanJob).toContain('REVIEW_PR_LIVE=');
    expect(reviewScanJob).toContain(
      'review-pr in flight on this head — holding this round',
    );
    expect(reviewScanJob).toContain('fleet_row "${PR}" \'review-in-flight\'');
    // The gate must sit BEFORE the stale-base update (a merge-main is exactly
    // the push that killed two reviews on #8830) and the feedback dispatch.
    expect(reviewScanJob.indexOf('REVIEW_PR_LIVE=')).toBeLessThan(
      reviewScanJob.indexOf('Auto-rerun a check that died on INFRASTRUCTURE'),
    );
    expect(reviewScanJob.indexOf('REVIEW_PR_LIVE=')).toBeLessThan(
      reviewScanJob.indexOf('Auto-update a PR that is red ONLY'),
    );
    expect(reviewScanJob.indexOf('REVIEW_PR_LIVE=')).toBeLessThan(
      reviewScanJob.indexOf('N_FAILED_CHECKS='),
    );
    expect(
      reviewScanJob.lastIndexOf('if [[ "${REVIEW_PR_LIVE}" == "true" ]]'),
    ).toBeGreaterThan(reviewScanJob.indexOf('if [[ "${ROUND}" -ge'));

    // Replay the REAL extracted liveness filter over rollup fixtures.
    const filter = reviewScanJob.match(
      /REVIEW_PR_LIVE="\$\(jq -r[\s\S]*?<<< "\$\{CHECKS_JSON\}"\)"/,
    )?.[0];
    expect(filter).toBeTruthy();
    const run = (checks) =>
      execFileSync(
        'bash',
        [
          '-c',
          `CHECKS_JSON='${JSON.stringify(checks)}'\n${filter}\nprintf '%s' "$REVIEW_PR_LIVE"`,
        ],
        { env: { ...process.env }, encoding: 'utf8' },
      );
    const started = '2026-08-10T10:05:49Z';
    // Only a running review blocks; a queued review has no work to lose.
    for (const status of [
      'QUEUED',
      'IN_PROGRESS',
      'PENDING',
      'WAITING',
      'REQUESTED',
    ]) {
      expect(
        run([
          {
            name: 'review-pr',
            workflowName: '🧐 Qwen Pull Request Review',
            status,
            startedAt: started,
          },
        ]),
      ).toBe(status === 'IN_PROGRESS' ? 'true' : 'false');
    }
    expect(
      run([
        {
          name: 'PR lifecycle review / review-pr',
          workflowName: 'Qwen Triage',
          status: 'IN_PROGRESS',
        },
      ]),
    ).toBe('true');
    expect(
      run([
        {
          name: 'review-pr',
          workflowName: 'Other',
          status: 'IN_PROGRESS',
        },
      ]),
    ).toBe('false');
    // A concluded review does NOT block (that would reintroduce #7416's wait).
    expect(
      run([
        {
          name: 'review-pr',
          workflowName: '🧐 Qwen Pull Request Review',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
        },
      ]),
    ).toBe('false');
    // Other checks in flight are this gate's business as usual — not live.
    expect(
      run([{ name: 'Test (ubuntu-latest, Node 22.x)', status: 'IN_PROGRESS' }]),
    ).toBe('false');

    expect(reviewScanJob).not.toContain('REVIEW_RUNS_JSON');

    // Ack-on-defer: a real-time HUMAN review that the gate defers gets one
    // visible acknowledgment per in-flight review run (marker keyed on the
    // review-pr check's startedAt); the review bot's own findings never ack.
    expect(reviewScanJob).toContain('"${REVIEW_SENDER}" != "${REVIEW_BOT}"');
    expect(reviewScanJob).toContain('autofix-review-deferred');
    expect(reviewScanJob).toContain('select((.user.login // "") == $ab)');
    expect(workflow).toContain(
      "review_sender: '${{ github.event.review.user.login }}'",
    );
    // An empty startedAt must skip the ack, not arm an always-matching marker.
    expect(reviewScanJob).toContain('select(. != "") ] | first // ""');
    expect(reviewScanJob).toContain(
      'has no startedAt yet (queued); a later scan acks once it starts',
    );
  });

  it('auto-updates a PR red only from a stale base, gated on green-on-main', () => {
    // A PR can be red purely because it merged a main that was broken then and
    // is fixed now (a web-shell TS break, an agent-registry test — both stranded
    // healthy PRs today). The gate: the SAME failing check passes on current
    // main (main is healthy), so merging main in cannot pull a NEW breakage.
    // A marker comment bounds repetition.
    const block = reviewScanJob.match(
      /( {12}# Auto-update a PR that is red ONLY because of a stale base[\s\S]*?\n {12}fi\n)\n {12}N_FAILED_CHECKS=/,
    )?.[1];
    expect(block).toBeTruthy();
    const script = block.replace(/^ {12}/gm, '');

    const run = ({
      prChecks,
      mainGreen,
      cmp = 'behind',
      updateOk = true,
      mainHead = 'mainhead999',
      prHeadOid = 'prhead123',
      dryRun = false,
      hasMarker = false,
      actor = 'autofix-bot',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'ub-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'gh'),
        [
          '#!/usr/bin/env bash',
          `echo "$*" >> ${JSON.stringify(join(dir, 'calls.log'))}`,
          'for a in "$@"; do case "$a" in',
          `  user) printf '%s' ${JSON.stringify(actor)}; exit 0;;`,
          `  *compare*) printf '%s' "${cmp}"; exit 0;;`,
          `  *update-branch*) ${updateOk ? '' : `printf 'HTTP 409: merge conflict' >&2; `}exit ${updateOk ? 0 : 1};;`,
          'esac; done',
          'exit 0',
        ].join('\n'),
      );
      chmodSync(join(bin, 'gh'), 0o755);
      // ic.json: the marker check reads this file for a recent base-updated
      // marker. An empty array means no marker; a populated one simulates a
      // recent update.
      const icJson = hasMarker
        ? JSON.stringify([
            {
              user: { login: 'autofix-bot' },
              body: '<!-- autofix-base-updated -->',
              created_at: new Date().toISOString(),
            },
          ])
        : '[]';
      writeFileSync(join(dir, 'ic.json'), icJson);
      // Wrap in a for-loop so the block's `continue` is legal; a sentinel after
      // the loop body tells us whether `continue` fired (stale-base path) or the
      // block fell through (no update). Production runs -eo pipefail; match it.
      const out = execFileSync(
        'bash',
        [
          '-c',
          `set -eo pipefail\nfleet_row(){ :; }\nfor _ in x; do\n${script}\nprintf 'FELL_THROUGH'\ndone`,
        ],
        {
          env: {
            ...process.env,
            REPO: 'o/r',
            PR: '1',
            MAIN_HEAD: mainHead,
            MAIN_GREEN_CHECKS: JSON.stringify(mainGreen),
            CHECKS_JSON: JSON.stringify(prChecks),
            PR_HEAD_OID: prHeadOid,
            DRY_RUN: dryRun ? 'true' : 'false',
            AUTOFIX_BOT: 'autofix-bot',
            WORKDIR: dir,
            PATH: `${bin}:${process.env.PATH}`,
          },
          encoding: 'utf8',
        },
      );
      const calls = existsSync(join(dir, 'calls.log'))
        ? readFileSync(join(dir, 'calls.log'), 'utf8')
        : '';
      rmSync(dir, { recursive: true, force: true });
      return {
        updated: /pulls\/1\/update-branch/.test(calls),
        cas: /expected_head_sha=prhead123/.test(calls),
        continued: !out.includes('FELL_THROUGH'),
        markerPosted: /autofix-base-updated/.test(calls),
      };
    };
    const FAIL = (name) => ({ name, conclusion: 'FAILURE' });
    const FAIL_STATE = (name) => ({ name, state: 'FAILURE' });
    const OK = (name) => ({ name, conclusion: 'SUCCESS' });

    // Stale-base red: fails here, passes on main, and the PR is behind →
    // update & skip.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
      }),
    ).toEqual({
      updated: true,
      cas: true,
      continued: true,
      markerPosted: true,
    });
    // The .conclusion // .state // "" fallback: a check reported with only
    // state (no conclusion) is still matched.
    expect(
      run({
        prChecks: [FAIL_STATE('Test')],
        mainGreen: ['Test'],
      }),
    ).toEqual({
      updated: true,
      cas: true,
      continued: true,
      markerPosted: true,
    });
    // Red on the PR AND red on main (main is also broken) → not stale-base.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: [],
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // Red but the PR already contains main (ahead) → no-op skip.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        cmp: 'ahead',
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // Diverged also counts as behind (has commits main lacks AND vice versa).
    expect(
      run({
        prChecks: [FAIL('Lint')],
        mainGreen: ['Lint'],
        cmp: 'diverged',
      }),
    ).toEqual({
      updated: true,
      cas: true,
      continued: true,
      markerPosted: true,
    });
    // No red at all → nothing to do.
    expect(
      run({
        prChecks: [OK('Test')],
        mainGreen: ['Test'],
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // update-branch fails (a merge conflict): still attempted and logged, but
    // the scan falls through to feedback processing rather than skipping the PR.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        updateOk: false,
      }),
    ).toEqual({
      updated: true,
      cas: true,
      continued: false,
      markerPosted: false,
    });
    // DRY_RUN: the scan must NOT call update-branch — it logs and skips.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        dryRun: true,
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: true,
      markerPosted: false,
    });
    // A Qwen Autofix check that fails on the PR and passes on main must NOT
    // be treated as stale-base red — the exclusion filter keeps the workflow's
    // own failing checks from triggering an update-branch.
    expect(
      run({
        prChecks: [
          {
            name: 'Build',
            conclusion: 'FAILURE',
            workflowName: 'Qwen Autofix',
          },
        ],
        mainGreen: ['Build'],
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // review-address is also a Qwen Autofix check and is excluded (the old
    // carve-out was inverted relative to the description's intent).
    expect(
      run({
        prChecks: [
          {
            name: 'review-address (1)',
            conclusion: 'FAILURE',
            workflowName: 'Qwen Autofix',
          },
        ],
        mainGreen: ['review-address (1)'],
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // review-pr red (a timeout on THIS diff) with green-on-main must NOT
    // trigger a base update: merging main only restarts the review and
    // starves pending feedback (#16408). The scan falls through to the
    // feedback gates instead.
    expect(
      run({
        prChecks: [FAIL('review-pr')],
        mainGreen: ['review-pr'],
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    const lifecycleReview = 'PR lifecycle review / review-pr';
    expect(
      run({
        prChecks: [FAIL(lifecycleReview)],
        mainGreen: [lifecycleReview],
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // The exclusion is review-pr-only: a mixed red still updates for the
    // OTHER check, so the gate keeps serving genuine stale-base reds.
    expect(
      run({
        prChecks: [FAIL('review-pr'), FAIL('Test')],
        mainGreen: ['review-pr', 'Test'],
      }),
    ).toEqual({
      updated: true,
      cas: true,
      continued: true,
      markerPosted: true,
    });
    // MAIN_HEAD empty (initial gh api failure): the -n guard prevents any
    // update-branch call.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        mainHead: '',
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // CMP_STATUS empty (compare API failure): empty falls through (no update).
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        cmp: '',
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // Repetition guard: a recent base-updated marker prevents re-updating.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        hasMarker: true,
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // PR_HEAD_OID empty (headRefOid missing from PR metadata): the -n guard
    // prevents any update-branch call.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        prHeadOid: '',
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
    // Wrong PAT identity: the mutating update-branch and its marker are
    // skipped (convention: verify identity before ANY write), and the scan
    // falls through to feedback processing rather than updating under a
    // foreign login the dedup could never see.
    expect(
      run({
        prChecks: [FAIL('Test')],
        mainGreen: ['Test'],
        actor: 'some-other-bot',
      }),
    ).toEqual({
      updated: false,
      cas: false,
      continued: false,
      markerPosted: false,
    });
  });

  it('resolves MAIN_GREEN_CHECKS from the last-merged PR check-runs, once per scan', () => {
    // The stale-base gate reads MAIN_GREEN_CHECKS, but the test above injects it
    // as a pre-built env var, sidestepping the three gh calls and the jq
    // aggregation that populate it. Exercise that population block end-to-end:
    // resolve main's head -> the PR that produced it -> that PR's check-runs,
    // then concatenate pages and unique them. Every failure path must fail safe
    // to an empty set (no update-branch can then trigger).
    const popBlock = reviewScanJob.match(
      /( {10}MAIN_HEAD="\$\(gh api "repos\/\$\{REPO\}\/commits\/main" --jq '\.sha'[\s\S]*?\n {10}fi\n)/,
    )?.[1];
    expect(popBlock).toBeTruthy();
    // The server-side filter keeps only successfully-concluded check-runs, by
    // name; pin it so a change to the conclusion predicate is caught (the stub
    // below cannot execute this --jq itself).
    expect(popBlock).toContain('select(.conclusion == "success") | .name');
    const popScript = popBlock.replace(/^ {10}/gm, '');

    const runPop = ({
      mainSha = 'mainsha123',
      prHeadSha = 'prheadsha456',
      greenPages = [
        ['Test', 'Lint'],
        ['Lint', 'Build'],
      ],
      mainFails = false,
      pullsFails = false,
      checkRunsFails = false,
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'mgc-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const pageArgs = greenPages
        .map((p) => `'${JSON.stringify(p)}'`)
        .join(' ');
      writeFileSync(
        join(bin, 'gh'),
        [
          '#!/usr/bin/env bash',
          'for a in "$@"; do case "$a" in',
          `  *commits/main) ${mainFails ? 'exit 1' : `printf '%s' '${mainSha}'`}; exit 0;;`,
          `  */pulls) ${pullsFails ? 'exit 1' : `printf '%s' '${prHeadSha}'`}; exit 0;;`,
          `  *check-runs) ${checkRunsFails ? 'exit 1' : `printf '%s\\n' ${pageArgs}`}; exit 0;;`,
          'esac; done',
          'exit 0',
        ].join('\n'),
      );
      chmodSync(join(bin, 'gh'), 0o755);
      const out = execFileSync(
        'bash',
        [
          '-c',
          `set -eo pipefail\n${popScript}\njq -n --arg h "$MAIN_HEAD" --argjson g "$MAIN_GREEN_CHECKS" '{mainHead:$h, green:$g}'`,
        ],
        {
          env: {
            ...process.env,
            REPO: 'o/r',
            PATH: `${bin}:${process.env.PATH}`,
          },
          encoding: 'utf8',
        },
      );
      rmSync(dir, { recursive: true, force: true });
      return JSON.parse(out);
    };

    // Two pages aggregate (concatenate then unique, lexical order).
    expect(runPop({})).toEqual({
      mainHead: 'mainsha123',
      green: ['Build', 'Lint', 'Test'],
    });
    // A single page with a duplicate also uniques.
    expect(runPop({ greenPages: [['Test', 'Test', 'Lint']] })).toEqual({
      mainHead: 'mainsha123',
      green: ['Lint', 'Test'],
    });
    // commits/main fails -> fail-safe empty.
    expect(runPop({ mainFails: true })).toEqual({ mainHead: '', green: [] });
    // The /pulls resolution fails -> fail-safe empty.
    expect(runPop({ pullsFails: true })).toEqual({
      mainHead: 'mainsha123',
      green: [],
    });
    // check-runs fails -> fail-safe empty.
    expect(runPop({ checkRunsFails: true })).toEqual({
      mainHead: 'mainsha123',
      green: [],
    });
  });

  it('auto-reruns a check that died on infrastructure, once, guarded by run_attempt', () => {
    // A self-hosted runner losing the server (or the disk filling) reds a check
    // for a reason unrelated to the PR; it clears on a rerun (#7490's E2E:
    // "runner lost communication" → green on the rerun). The scan reruns such a
    // failed job ONCE, and run_attempt is the guard: a run already at attempt 2
    // and still infra-failing is persistent and left alone — no infinite loop.
    const block = reviewScanJob.match(
      /( {12}# Auto-rerun a check that died on INFRASTRUCTURE[\s\S]*?\n {12}fi\n)\n {12}# startedAt is the only staleness/,
    )?.[1];
    expect(block).toBeTruthy();
    const script = block.replace(/^ {12}/gm, '');

    // Single-source the signature list from the workflow rather than re-typing
    // it here, so the production value and this test can never drift out of
    // sync (same extract-from-source idiom as NON_BLOCKING_CHECKS above). Read
    // it through the YAML parser, not a quote-shaped regex: the handoff
    // signature contains apostrophes, so Prettier renders this scalar
    // double-quoted, and a single-quote-only pattern extracts '' from it. The
    // toContain guards then fail loudly instead of driving the block below
    // with an empty pattern, which matches every annotation and would pass
    // every "this reruns" case while asserting nothing.
    const workflowEnv = parse(workflow).env ?? {};
    const INFRA_SIGNATURES = workflowEnv.INFRA_FAILURE_SIGNATURES ?? '';
    expect(INFRA_SIGNATURES).toContain('lost communication with the server');
    // The retry only: the first download's timeout is continue-on-error, so
    // its annotation can survive on a check run the retry already recovered.
    expect(INFRA_SIGNATURES).toContain(
      "The action 'Retry downloading the built tree' has timed out",
    );
    expect(firstDownloadStep, 'no first-download step in ci.yml').toBeTruthy();
    expect(INFRA_SIGNATURES).not.toContain(
      `The action '${firstDownloadStep}' has timed out`,
    );
    // The deterministic configuration class is a separate list: its members
    // must be absent from the rerun class, and an empty extraction would make
    // the skip branch match every annotation, so guard it here too.
    const CONFIG_SIGNATURES = workflowEnv.CONFIG_FAILURE_SIGNATURES ?? '';
    expect(CONFIG_SIGNATURES).toContain('HOST_LOAD_MAX_RATIO');
    for (const token of CONFIG_SIGNATURES.split('|')) {
      expect(INFRA_SIGNATURES).not.toContain(token);
    }

    const run = ({
      checks,
      annotations,
      attempt = 1,
      rerunOk = true,
      crName = 'E2E',
      wfName = 'CI',
      reviewLive = false,
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'infra-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      // Stubbed gh: check-runs → one failed run-1 check-run with annotations;
      // annotations → the given message; runs/{id} → run_attempt; POST
      // rerun-failed-jobs → success/fail. Records the rerun POST.
      // The workflow calls check-runs with a --jq filter that yields, per
      // failed check-run WITH annotations, a `<id>\t<details_url>\t<name>`
      // line; the stub emits what that filter would produce (a single line
      // when there is an annotation, nothing otherwise) rather than raw JSON
      // the stub can't filter.
      const crTsv = annotations
        ? `42\thttps://github.com/o/r/actions/runs/9001/job/5\t${crName}\n`
        : '';
      writeFileSync(
        join(bin, 'gh'),
        [
          '#!/usr/bin/env bash',
          `echo "$*" >> ${JSON.stringify(join(dir, 'calls.log'))}`,
          'args="$*"',
          `case "$args" in`,
          // %b so the \t/\n in the stubbed tsv become a real tab/newline (the
          // filter's @tsv output), which `IFS=$'\\t' read` then splits.
          `  *"/commits/"*"/check-runs"*) printf '%b' ${JSON.stringify(crTsv)}; exit 0;;`,
          `  *"/check-runs/42/annotations"*) printf '%s' ${JSON.stringify(annotations || '')}; exit 0;;`,
          `  *"/actions/runs/9001"*"rerun-failed-jobs"*) exit ${rerunOk ? 0 : 1};;`,
          `  *"/actions/runs/9001"*) printf '${attempt}\\t${wfName}'; exit 0;;`,
          'esac',
          'exit 0',
        ].join('\n'),
      );
      chmodSync(join(bin, 'gh'), 0o755);
      const out = execFileSync(
        'bash',
        [
          '-c',
          `set -uo pipefail\nfleet_row(){ :; }\nfor _ in x; do\n${script}\nprintf 'FELL_THROUGH'\ndone`,
        ],
        {
          env: {
            ...process.env,
            REPO: 'o/r',
            PR: '1',
            PR_META: JSON.stringify({ headRefOid: 'headSHA' }),
            PR_HEAD_OID: 'headSHA',
            REVIEW_PR_LIVE: reviewLive ? 'true' : 'false',
            CHECKS_JSON: JSON.stringify(checks),
            INFRA_FAILURE_SIGNATURES: INFRA_SIGNATURES,
            CONFIG_FAILURE_SIGNATURES: CONFIG_SIGNATURES,
            PATH: `${bin}:${process.env.PATH}`,
          },
          encoding: 'utf8',
        },
      );
      const calls = existsSync(join(dir, 'calls.log'))
        ? readFileSync(join(dir, 'calls.log'), 'utf8')
        : '';
      rmSync(dir, { recursive: true, force: true });
      return {
        reran: /rerun-failed-jobs/.test(calls),
        continued: !out.includes('FELL_THROUGH'),
      };
    };
    const FAIL = { name: 'E2E', conclusion: 'FAILURE' };
    const OK = { name: 'E2E', conclusion: 'SUCCESS' };

    // Infra death (runner lost the server) on attempt 1 → rerun & skip.
    expect(
      run({
        checks: [FAIL],
        annotations:
          'The self-hosted runner lost communication with the server',
      }),
    ).toEqual({ reran: true, continued: true });
    // A per-host test lock starving past its budget (#14550) is capacity
    // contention on the shared pool, not the PR's change: no test ran.
    expect(
      run({
        checks: [FAIL],
        annotations: 'sdk-java host lock not acquired within 40 minutes',
      }),
    ).toEqual({ reran: true, continued: true });
    // A malformed repository variable is deterministic: a re-run fails
    // identically, so the scan must not rerun it — and must not spend an agent
    // round on a typo no branch can fix either. It skips the PR for a human
    // while the gate's own refusal, which a re-run can move off the host,
    // stays in the rerun class (#16987 R1-1).
    expect(
      run({
        checks: [FAIL],
        annotations:
          "::error::HOST_LOAD_MAX_RATIO must be a positive number or 'off', got '0'",
      }),
    ).toEqual({ reran: false, continued: true });
    expect(
      run({
        checks: [FAIL],
        annotations:
          '::error::Host load gate breached on ecs-qwen-hk1-4: five-minute load 145.00 on 64 CPUs',
      }),
    ).toEqual({ reran: true, continued: true });
    // The disk floor gate is the same class, and was missing while its
    // sibling was here. Measured 2026-11-12: /tmp on the host behind
    // ecs-qwen-hz3-10/hz3-12 was at 10,3xx free inodes against the 100,000
    // floor, failing `web-shell E2E Smoke` at the gate on #17022 and #17011
    // with every later step skipped. The inode arm is the one that reads as
    // code: 105 GiB still free at 15% used, so no ENOSPC text appears at all
    // and only the gate's own phrase identifies it. An agent cannot fix
    // another host's inode count; a re-run can land elsewhere.
    expect(
      run({
        checks: [FAIL],
        annotations:
          '::error::Disk floor breached on ecs-qwen-hz3-12: /tmp has 10300 free inodes, below the 100000 floor. Failing before the heavy step instead of dying on ENOSPC mid-run — re-run the job to land on a host with headroom.',
      }),
    ).toEqual({ reran: true, continued: true });
    // …but its OWN malformed floor is deterministic, like the host load
    // gate's: the variable cannot change between attempts, so this is a
    // human's configuration fix and never a rerun.
    for (const annotation of [
      '::error::DISK_FLOOR_MIN_FREE_KB must be a non-negative integer of at most 18 digits',
      '::error::DISK_FLOOR_MIN_FREE_INODES must be a non-negative integer of at most 18 digits',
      '::error::DISK_FLOOR_MAX_USED_PCT must be a percentage between 1 and 100',
    ]) {
      expect(run({ checks: [FAIL], annotations: annotation })).toEqual({
        reran: false,
        continued: true,
      });
    }
    // A REAL failure (no infra signature in the annotation) → never rerun; the
    // agent/human handles it. This is the gate that stops masking real bugs.
    expect(
      run({
        checks: [FAIL],
        annotations: 'Expected 1 argument but got 2 — src/foo.ts:10',
      }),
    ).toEqual({ reran: false, continued: false });
    // A live review-pr must win: rerunning review-address can push and cancel
    // that review, so the infra recovery waits for the next scan.
    expect(
      run({
        checks: [FAIL],
        annotations:
          'The self-hosted runner lost communication with the server',
        reviewLive: true,
      }),
    ).toEqual({ reran: false, continued: false });
    // Already reran once (attempt 2) and still infra-failing → persistent, do
    // not loop.
    expect(
      run({
        checks: [FAIL],
        annotations: 'No space left on device',
        attempt: 2,
      }),
    ).toEqual({ reran: false, continued: false });
    // No failed check at all → the block is skipped entirely.
    expect(run({ checks: [OK], annotations: '' })).toEqual({
      reran: false,
      continued: false,
    });
    // Infra signature but the rerun POST fails (e.g. PAT lacks actions:write) →
    // no crash, falls through to normal processing.
    expect(
      run({
        checks: [FAIL],
        annotations: 'No space left on device',
        rerunOk: false,
      }),
    ).toEqual({ reran: true, continued: false });
    // Each remaining production signature also triggers a rerun.
    for (const msg of [
      'ENOSPC',
      'The runner has received a shutdown signal',
      'The runner has received an unexpected signal',
      'Failed to initialize container for job',
      'The runner was lost',
      'The runner was terminated',
      'The runner has been lost',
      'The runner has been terminated',
      'fatal: fetch-pack: invalid index-pack output',
      'error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly: CANCEL (err 8)',
      // #13622: the hosted pool never assigned a runner — no step ran.
      'The job was not started because it repeatedly failed to be acquired (5 attempts).',
    ]) {
      expect(run({ checks: [FAIL], annotations: msg })).toEqual({
        reran: true,
        continued: true,
      });
    }
    // #6506: a git fetch died mid-checkout, then hung the job into the 20m
    // limit. The bare timeout line is deliberately NOT a signature (it can be a
    // real regression), but the transport death IS — and one matching line
    // classifies the whole run, so the co-present timeout does not block it.
    expect(
      run({
        checks: [FAIL],
        annotations: [
          'The job has exceeded the maximum execution time of 20m0s',
          'fatal: fetch-pack: invalid index-pack output',
          'error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly: CANCEL (err 8)',
        ].join('\n'),
      }),
    ).toEqual({ reran: true, continued: true });
    // A BARE job timeout with no transport/infra signature is NOT rerun — it
    // can be a real regression (a test hanging on the PR's own code).
    expect(
      run({
        checks: [FAIL],
        annotations: 'The job has exceeded the maximum execution time of 20m0s',
      }),
    ).toEqual({ reran: false, continued: false });
    // #16927: the built-tree handoff is the ONE step timeout admitted, and by
    // name. The artifact fetch can expire at its 15-minute cap with zero tests
    // run, and what makes the transfer stall is OPEN — #16927's 09:26:51Z
    // measurements retract the earlier proxy theory, so this classifies the
    // failure without diagnosing it (see af-076). The scan must rerun it rather
    // than hand a transport fault to an agent.
    expect(
      run({
        checks: [FAIL],
        annotations:
          "The action 'Retry downloading the built tree' has timed out after 15 minutes.",
      }),
    ).toEqual({ reran: true, continued: true });
    // …but ONLY the retry. The first download carries
    // `continue-on-error: true`, so its timeout cannot end the job and its
    // annotation stays on the check run after the retry recovers — a blob of
    // that stale line beside a real failure must not read as infrastructure,
    // or the loop reruns a genuine regression and never addresses it.
    expect(
      run({
        checks: [FAIL],
        annotations: [
          `The action '${firstDownloadStep}' has timed out after 15 minutes.`,
          "The action 'Run tests and generate reports' has timed out after 15 minutes.",
        ].join('\n'),
      }),
    ).toEqual({ reran: false, continued: false });
    // …and the name anchor is what keeps the rule above intact: every OTHER
    // step timeout still falls through to the agent. Widening the signature to
    // the bare phrase would rerun a genuinely hung suite into silence.
    for (const msg of [
      "The action 'Run tests and generate reports' has timed out after 45 minutes.",
      "The action 'Run required no-AK integration gate' has timed out after 20 minutes.",
      "The action 'Run web-shell browser smoke' has timed out after 30 minutes.",
      "The action 'Install Dependencies' has timed out after 30 minutes.",
    ]) {
      expect(run({ checks: [FAIL], annotations: msg })).toEqual({
        reran: false,
        continued: false,
      });
    }
    // Self-trigger guard: a "Qwen Autofix" workflow's own failed check must NOT
    // be rerun (prevents the autofix from re-triggering itself), UNLESS the
    // check is a review-address job (the exception carved out in the jq filter).
    const AUTOFIX_CHECK = {
      name: 'E2E',
      conclusion: 'FAILURE',
      workflowName: 'Qwen Autofix',
    };
    expect(
      run({ checks: [AUTOFIX_CHECK], annotations: 'No space left on device' }),
    ).toEqual({ reran: false, continued: false });
    expect(
      run({
        checks: [
          {
            name: 'review-address issue-123',
            conclusion: 'FAILURE',
            workflowName: 'Qwen Autofix',
          },
        ],
        annotations: 'No space left on device',
      }),
    ).toEqual({ reran: true, continued: true });
    // In-loop self-trigger guard: the gate above blocks a PR whose ONLY
    // failed check is Qwen Autofix, but when a non-Autofix check ALSO failed
    // the gate passes and FAILED_CRS returns ALL failed check-runs — the
    // in-loop filter must skip the Autofix run so it cannot consume the
    // single rerun slot.
    expect(
      run({
        checks: [FAIL],
        annotations: 'No space left on device',
        wfName: 'Qwen Autofix',
      }),
    ).toEqual({ reran: false, continued: false });
    // …but a review-address job from the Autofix workflow IS rerun (the
    // exception carved out in both the gate and the in-loop filter).
    expect(
      run({
        checks: [FAIL],
        annotations: 'No space left on device',
        crName: 'review-address issue-123',
        wfName: 'Qwen Autofix',
      }),
    ).toEqual({ reran: true, continued: true });
  });

  it('keeps a still-red check visible, but only once per head', () => {
    // A red check is a STATE, not the instant it turned red. Counting only
    // "failed since the watermark" made a still-failing PR invisible the
    // moment the watermark passed the failure. Measured: #6451 (3 reds
    // completed 09:30-09:51, watermark 10:55), #7357 (red 07:59, watermark
    // 09:18), #7390 (red and watermark BOTH 11:27:37, so a strict `>` hid it
    // the instant it appeared) — all three sat red for hours while every scan
    // logged "nothing new".
    const block = reviewScanJob.match(
      /LIVE_HEAD="\$\(jq -r[\s\S]*?\n {12}fi\n/,
    )?.[0];
    expect(block).toBeTruthy();
    const script = block.replace(/^ {12}/gm, '');
    const run = (reds, redHead, liveHead) =>
      execFileSync(
        'bash',
        ['-c', `set -uo pipefail\n${script}\nprintf '%s' "$N_RED_NOW"`],
        {
          env: {
            ...process.env,
            PR_META: JSON.stringify({ headRefOid: liveHead }),
            CHECKS_JSON: JSON.stringify(
              reds.map((name) => ({
                name,
                conclusion: 'FAILURE',
                workflowName: 'CI',
              })),
            ),
            RED_HEAD: redHead,
          },
          encoding: 'utf8',
        },
      );

    // Never evaluated: the red is visible however old it is.
    expect(run(['Test'], '', 'abc123')).toBe('1');
    // Already evaluated on THIS head: left alone. This is what bounds it to
    // one look per head instead of re-selecting the PR every single scan.
    expect(run(['Test'], 'abc123', 'abc123')).toBe('0');
    // A new commit re-opens it — the reds now belong to a head nobody judged.
    expect(run(['Test'], 'old999', 'abc123')).toBe('1');
    // Green stays green.
    expect(run([], '', 'abc123')).toBe('0');
    expect(run(['a', 'b', 'c'], '', 'abc123')).toBe('3');
    // Empty LIVE_HEAD → fail-closed regardless of RED_HEAD. Without this,
    // a simplified guard (removing -n) would select a PR with no evaluable head.
    expect(run(['Test'], '', '')).toBe('0');
    expect(run(['Test'], 'abc123', '')).toBe('0');

    // The count must actually GATE selection — computing it and then not
    // consulting it is the whole bug, and every other assertion here still
    // passes without this line.
    const idleGate = reviewScanJob.match(
      /if \[\[ "\$\{N_REVIEWS\}" -eq 0[^\n]*\]\]; then/,
    )?.[0];
    expect(idleGate).toBeTruthy();
    expect(idleGate).toContain('"${N_RED_NOW}" -eq 0');

    // The head is recorded by its OWN marker inside the eval comment, so no
    // ts/acted/round parser changes — and the comment still matches the eval
    // filter, so the agent never sees it as feedback.
    expect(reviewScanJob).toContain('autofix-redcheck head=([0-9a-f]+)');
    expect(
      workflowWithScripts.match(
        /<!-- autofix-redcheck head=\$\{REPORT_HEAD\} -->/g,
      ) ?? [],
    ).toHaveLength(3);
    // Every step that EMITS the marker must define REPORT_HEAD itself — a
    // shell variable does not cross step boundaries — and no step may define
    // it without emitting. Counting the two kinds separately missed exactly
    // this: one assignment had landed in `issue-autofix`, which emits no
    // marker and has no ${PR} in scope, while review-address's handoff step
    // emitted the marker with the variable unset. Both counts were "right";
    // the pairing was not.
    // Checked PER STEP BLOCK, not by step name: `Report dry-run / failure`
    // exists in BOTH issue-autofix and review-address, so a name-keyed set
    // merges them and the misplacement stays invisible — that is how the
    // first version of this assertion passed while the bug was live.
    let emitterSteps = 0;
    // The push step's body is a sibling script, so it is no longer one of the
    // YAML step blocks — it is checked as one more block here. The pairing is
    // per emitting UNIT (step body or the script it invokes), which is the
    // scope a shell variable actually spans.
    const emitterBodies = [
      ...[
        ...workflow.matchAll(
          /\n {6}- name: '(?:[^']+)'\n([\s\S]*?)(?=\n {6}- name: '|\n {2}[a-z][a-z0-9-]*:\n|$)/g,
        ),
      ].map((m) => m[1]),
      pushAndReportScript,
    ];
    for (const body of emitterBodies) {
      const emits = body.includes(
        '<!-- autofix-redcheck head=${REPORT_HEAD} -->',
      );
      const defines = body.includes('REPORT_HEAD="${CHECKED_OUT_HEAD}"');
      expect(emits).toBe(defines);
      if (emits) emitterSteps += 1;
    }
    expect(emitterSteps).toBe(2);
    // The head is captured in prepare (before agent mutations) and forwarded
    // via a step output — not re-fetched from the API at report time, which
    // could return a DIFFERENT head if the branch moved during the run.
    expect(prepareBranchAndFeedbackStep).toContain(
      'CHECKED_OUT_HEAD="$(git rev-parse HEAD)"',
    );
    expect(prepareBranchAndFeedbackStep).toContain(
      'checked_out_head=${CHECKED_OUT_HEAD}',
    );
    expect(workflowWithScripts).not.toContain('REPORT_HEAD="$(gh api');
    // The handoff step must NOT stamp the redcheck marker when the agent
    // evaluated nothing (sentinel ts): doing so would make RED_HEAD ==
    // LIVE_HEAD and the retry scan would see N_RED_NOW=0, going idle
    // despite the handoff promising a retry.
    expect(reviewAddressReportStep).toContain(
      'if [[ "${MARK_TS}" != \'9999-12-31T23:59:59Z\' ]]; then',
    );
  });

  it('renders persistent red checks into the agent feedback', () => {
    // The scan selects a PR via N_RED_NOW (currently-red, head unjudged),
    // but the prepare step's "Failed checks" renderer only shows checks
    // that completed AFTER the watermark. In the exact case N_RED_NOW
    // targets (red completed before/equal to the watermark), the agent
    // would receive an empty "Failed checks" section with no check name
    // to reproduce. The "Still-red checks" section closes that gap.
    expect(prepareBranchAndFeedbackStep).toContain(
      '## Still-red checks (persisting from before the last evaluation)',
    );
    // The still-red section must use <= (complement of the > in "Failed
    // checks") so the two sections partition the red checks without overlap
    // or gap.
    const stillRedBlock = prepareBranchAndFeedbackStep.match(
      /Still-red checks[\s\S]*?checks\.json"/,
    )?.[0];
    expect(stillRedBlock).toBeTruthy();
    expect(stillRedBlock).toContain('<= $wm');
    // Must carry the same conclusion filter as N_RED_NOW (no CANCELLED:
    // a cancelled check is not a persistent red state).
    expect(stillRedBlock).toContain(
      'IN("FAILURE", "FAILED", "ERROR", "TIMED_OUT", "ACTION_REQUIRED")',
    );
    expect(stillRedBlock).not.toContain('CANCELLED');
    // Must carry the address-check carve-out, same as every other
    // failed-check selector.
    expect(stillRedBlock).toContain('startswith("review-address")');

    // Behavioral: the jq filter renders a persistent red check that the
    // "Failed checks" section (completedAt > wm) would miss.
    const jqFilter = stillRedBlock.match(
      /jq -r --arg wm.*?'([\s\S]*?)'\s*\\/,
    )?.[1];
    expect(jqFilter).toBeTruthy();
    const checksJson = JSON.stringify([
      {
        name: 'Test / unit',
        conclusion: 'FAILURE',
        workflowName: 'CI',
        completedAt: '2026-01-01T09:00:00Z',
      },
      {
        name: 'Lint',
        conclusion: 'SUCCESS',
        workflowName: 'CI',
        completedAt: '2026-01-01T09:00:00Z',
      },
      {
        name: 'Build',
        conclusion: 'FAILURE',
        workflowName: 'CI',
        completedAt: '2026-01-01T11:00:00Z',
      },
    ]);
    const result = execFileSync(
      'jq',
      ['-r', '--arg', 'wm', '2026-01-01T10:00:00Z', jqFilter],
      { encoding: 'utf8', input: checksJson },
    );
    // Test / unit completed BEFORE the watermark: shown in still-red.
    expect(result).toContain('Test / unit: FAILURE');
    // Build completed AFTER the watermark: NOT in still-red (it is in
    // "Failed checks" instead).
    expect(result).not.toContain('Build');
    // Green check: never shown.
    expect(result).not.toContain('Lint');
  });

  it('bounds fleet-wide simultaneity below the per-scan target budget', () => {
    // max-parallel is the ONE place different PRs wait on each other: the scan
    // emits every eligible PR (up to MAX_TARGETS_PER_SCAN) and the matrix
    // decides how many run at once. Measured at 3 on a scan that selected 7,
    // the 7th leg started 81 minutes late, each new leg beginning 3-4 seconds
    // after a slot freed.
    //
    // The number is a tuning knob and deliberately NOT pinned here. What is
    // pinned is that a bound exists and still binds: dropping the key, or
    // raising it to the target budget, both let one backlog open every agent
    // run at once — which is the thing the cap exists to prevent, and neither
    // would fail any other test.
    // Both are repository variables now, so what is checkable here is the
    // FALLBACK pair — the values that apply until an operator sets them.
    // Keeping the relation true for the fallbacks means an unconfigured repo
    // is still correctly bounded; for configured ones it is an operator
    // invariant, stated at both definitions.
    expect(reviewAddressJob).toContain('matrix:');
    const parallel = Number(
      reviewAddressJob.match(/max-parallel:.*?\|\|\s*(\d+)/)?.[1],
    );
    const targetBudget = Number(
      workflow.match(/MAX_TARGETS_PER_SCAN:.*?\|\|\s*(\d+)/)?.[1],
    );
    expect(Number.isInteger(parallel)).toBe(true);
    expect(parallel).toBeGreaterThan(0);
    expect(Number.isInteger(targetBudget)).toBe(true);
    expect(parallel).toBeLessThan(targetBudget);
  });

  it('behaviorally replays the stale-duplicate revalidation, including the conflict-only transition', () => {
    // Extract the stale-gate VERBATIM from 'Prepare branch and feedback'
    // (drift fails the test) and replay it over fixture feedback files. The
    // subtle case: a conflict-only duplicate. Both scans emit the PR with
    // watermark W; the first serialized job resolves the conflict, and with
    // no newer feedback its marker keeps ts=W while its ROUND advances — so
    // a ts-only comparison misses it. The gate must also treat
    // same-ts-but-newer-round (with the conflict now cleared) as stale.
    const staleGate = prepareBranchAndFeedbackStep.match(
      /(STALE='false'\n[\s\S]*?echo "effective_round=\$\{ROUND\}" >> "\$\{GITHUB_OUTPUT\}")/,
    )?.[1];
    expect(staleGate).toBeTruthy();
    const W = '2026-07-18T08:00:00Z';
    const runStaleGate = ({
      marks,
      conflict,
      round,
      reviews = [],
      acks = [],
      commands = [],
      // Default: the job was selected under the CURRENT window (the latest
      // ack, or 'none' before any takeover) — the normal, non-raced case.
      window = undefined,
      // The head this job checked out (CHECKED_OUT_HEAD). The no-op same-head
      // duplicate signature compares the live redcheck marker against it.
      head = 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
    }) => {
      const effWindow =
        window ?? (acks.length ? acks[acks.length - 1] : 'none');
      const dir = mkdtempSync(join(tmpdir(), 'autofix-stale-'));
      try {
        writeFileSync(
          join(dir, 'ic.json'),
          JSON.stringify([
            ...marks.map((m) => ({
              user: { login: 'qwen-code-dev-bot' },
              created_at: m.at ?? '2026-07-18T09:00:00Z',
              body: `eval <!-- autofix-eval ts=${m.ts} acted=${m.acted ?? 'true'} round=${m.round}${m.win ? ` win=${m.win}` : ''} -->${m.head ? `\n<!-- autofix-redcheck head=${m.head} -->` : ''}`,
            })),
            ...acks.map((at) => ({
              user: { login: 'qwen-code-dev-bot' },
              created_at: at,
              body: '🤝 … <!-- takeover-ack engaged -->',
            })),
            ...commands.map((at) => ({
              user: { login: 'wenshao' },
              author_association: 'OWNER',
              created_at: at,
              body: '@qwen-code /takeover',
            })),
          ]),
        );
        writeFileSync(join(dir, 'rv.json'), JSON.stringify(reviews));
        writeFileSync(join(dir, 'rc.json'), '[]');
        writeFileSync(join(dir, 'checks.json'), '[]');
        const out = join(dir, 'out.txt');
        writeFileSync(out, '');
        const stdout = execFileSync(
          'bash',
          [
            '-c',
            `${staleGate.replace(/\n {10}/g, '\n')}\nprintf '\\nADOPTED %s %s' "$WATERMARK" "$ROUND"`,
          ],
          {
            // This feedback-only replay must not diff the developer checkout.
            cwd: dir,
            env: {
              ...process.env,
              WORKDIR: dir,
              GITHUB_OUTPUT: out,
              WATERMARK: W,
              ROUND: String(round),
              CONFLICT: conflict,
              MAX_ROUNDS: '5',
              WINDOW: effWindow,
              CHECKED_OUT_HEAD: head,
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              REVIEW_BOT: 'qwen-code-review-bot',
              TRUSTED_ASSOC: '["OWNER","MEMBER","COLLABORATOR"]',
            },
            encoding: 'utf8',
          },
        );
        const adopted = stdout.match(/ADOPTED (\S+) (\S+)$/);
        const outputs = readFileSync(out, 'utf8');
        return {
          stale: outputs.includes('stale=true'),
          effectiveRound: outputs.match(/effective_round=(\d+)/)?.[1],
          wm: adopted?.[1],
          round: adopted?.[2],
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const F2 = {
      submitted_at: '2026-07-18T08:45:00Z',
      user: { login: 'doudouOUC' },
      author_association: 'MEMBER',
      state: 'CHANGES_REQUESTED',
    };
    // Conflict-only duplicate: sibling resolved and marked round 3 at ts=W;
    // our matrix says round 2, the conflict is now cleared → stale.
    expect(
      runStaleGate({
        marks: [
          { ts: W, round: 2 },
          { ts: W, round: 3 },
        ],
        conflict: 'false',
        round: 2,
      }).stale,
    ).toBe(true);
    // First job of a conflict round: round has not advanced → proceeds.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 2 }],
        conflict: 'false',
        round: 2,
      }).stale,
    ).toBe(false);
    // A live conflict is always actionable, even past a sibling's marker.
    expect(
      runStaleGate({
        marks: [
          { ts: W, round: 2 },
          { ts: W, round: 3 },
        ],
        conflict: 'true',
        round: 2,
      }).stale,
    ).toBe(false);
    // ts-advanced duplicate (the original case): sibling evaluated through a
    // newer live watermark and nothing newer exists → stale.
    expect(
      runStaleGate({
        marks: [{ ts: '2026-07-18T08:30:00Z', round: 3 }],
        conflict: 'false',
        round: 2,
      }).stale,
    ).toBe(true);
    // Round advanced BUT trusted feedback arrived after the live watermark —
    // the queued job has real work and must NOT discard itself. It must ALSO
    // adopt the live round so its marker continues the sequence instead of
    // double-writing round 3.
    const advanced = runStaleGate({
      marks: [
        { ts: W, round: 2 },
        { ts: W, round: 3 },
      ],
      conflict: 'false',
      round: 2,
      reviews: [F2],
    });
    expect(advanced.stale).toBe(false);
    expect(advanced.round).toBe('3');
    expect(advanced.effectiveRound).toBe('3');
    // W/T1/T2: the sibling evaluated F1 through T1; F2 arrived after T1. The
    // duplicate proceeds for F2 but must adopt T1 as its effective watermark
    // so the renderers below list ONLY F2 — never the already-addressed F1.
    const T1 = '2026-07-18T08:30:00Z';
    const adopted = runStaleGate({
      marks: [{ ts: T1, round: 3 }],
      conflict: 'false',
      round: 2,
      reviews: [F2],
    });
    expect(adopted.stale).toBe(false);
    expect(adopted.wm).toBe(T1);
    expect(adopted.round).toBe('3');
    // Live round already at the hard cap: even with new feedback, running
    // would produce round MAX+1 work and a second capped marker, concealing
    // the cap the scan enforces — discard.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 5 }],
        conflict: 'false',
        round: 4,
        reviews: [F2],
      }).stale,
    ).toBe(true);
    // The terminal-handoff sentinel ts must never be adopted as a feedback
    // watermark (it would filter ALL future feedback out of the renderers).
    const sentinel = runStaleGate({
      marks: [{ ts: '9999-12-31T23:59:59Z', round: 3 }],
      conflict: 'false',
      round: 2,
      reviews: [F2],
    });
    expect(sentinel.wm).toBe(W);
    // …and the != sentinel guard itself, on a path that actually reaches
    // the adoption block: a live conflict skips the stale gate, so without
    // the guard the terminal ts would be adopted as the feedback watermark
    // and filter ALL future feedback out of the renderers.
    const sentinelConflict = runStaleGate({
      marks: [{ ts: '9999-12-31T23:59:59Z', round: 3 }],
      conflict: 'true',
      round: 2,
    });
    expect(sentinelConflict.stale).toBe(false);
    expect(sentinelConflict.wm).toBe(W);
    // Re-armed window: a pre-reset capped marker (window 'none') plus a
    // later engage ack — a job selected under the NEW key sees windowed live
    // round 0 and proceeds; the old marker can neither cap it nor make it
    // look like a same-ts round-advance duplicate.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 50 }],
        acks: ['2026-07-18T10:00:00Z'],
        conflict: 'false',
        round: 0,
      }).stale,
    ).toBe(false);
    // The other half of the race: a job still carrying the OLD window key
    // after a re-arm superseded it must discard — finishing would stamp an
    // old-sequence marker into the fresh window. The fixture is
    // DISCRIMINATING: the old-window marker's comment lands AFTER the ack
    // (created_at 11:00 > ack 10:00), so a timestamp-windowed
    // implementation would have counted it — only key equality excludes it.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 3, at: '2026-07-18T11:00:00Z' }],
        acks: ['2026-07-18T10:00:00Z'],
        conflict: 'false',
        round: 3,
        window: 'none',
      }).stale,
    ).toBe(true);
    // …unless it is resolving a live conflict, which stays actionable.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 3 }],
        acks: ['2026-07-18T10:00:00Z'],
        conflict: 'true',
        round: 3,
        window: 'none',
      }).stale,
    ).toBe(false);
    // A trusted command comment (@qwen-code /…) newer than the live
    // watermark is an INSTRUCTION, not feedback: without the command filter
    // it would count in LIVE_NEW and rescue this duplicate into a full
    // agent round about the command itself.
    expect(
      runStaleGate({
        marks: [
          { ts: W, round: 2 },
          { ts: W, round: 3 },
        ],
        conflict: 'false',
        round: 2,
        commands: ['2026-07-18T08:45:00Z'],
      }).stale,
    ).toBe(true);
    // No-op same-head duplicate (signature c): two scans both emit the PR with
    // watermark W; the first serialized job ends in a no-op, recording a
    // redcheck marker for head H while keeping ts=W and round UNCHANGED.
    // Neither the watermark nor the round trigger fires, so without the
    // redcheck re-check the second job would run the agent again and post a
    // duplicate report for the same head.
    const H = 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111';
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 2, acted: 'false', head: H }],
        conflict: 'false',
        round: 2,
        head: H,
      }).stale,
    ).toBe(true);
    // A new commit moved the head: the sibling judged a DIFFERENT head, so
    // this target is real work, not a duplicate.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 2, acted: 'false', head: H }],
        conflict: 'false',
        round: 2,
        head: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
      }).stale,
    ).toBe(false);
    // Same head, but trusted feedback arrived after the watermark the no-op
    // sibling evaluated through: the queued job has real work and proceeds.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 2, acted: 'false', head: H }],
        conflict: 'false',
        round: 2,
        head: H,
        reviews: [F2],
      }).stale,
    ).toBe(false);
    // Same head, but a live conflict is actionable regardless of the redcheck.
    expect(
      runStaleGate({
        marks: [{ ts: W, round: 2, acted: 'false', head: H }],
        conflict: 'true',
        round: 2,
        head: H,
      }).stale,
    ).toBe(false);
  });

  it('behaviorally replays the eligibility recheck across lifecycle and label states', () => {
    // Extract the recheck VERBATIM (drift fails the test) and run it with a
    // PATH-stubbed gh: the discard path must actually WRITE stale=true (and
    // the outputs later gates read) — string pins alone would stay green if
    // a future edit dropped the echo, leaving STALE empty and letting a
    // late always() failure post a spurious handoff for a discarded job.
    // ORDERING is part of the contract: the recheck must run BEFORE the PR
    // branch checkout (an isolated replay would survive a reordering that
    // checks out a closed/skip-labeled PR's branch first).
    expect(
      prepareBranchAndFeedbackStep.indexOf('target no longer eligible'),
    ).toBeLessThan(
      prepareBranchAndFeedbackStep.indexOf('git checkout -B "${BRANCH}"'),
    );
    const recheck = prepareBranchAndFeedbackStep.match(
      /(PR_LIVE="\$\(gh pr view[\s\S]*?exit 0\n {10}fi)/,
    )?.[1];
    expect(recheck).toBeTruthy();
    const runRecheck = (prJson, authorPerm = 'write') => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-elig-'));
      try {
        const gh = join(dir, 'gh');
        writeFileSync(
          gh,
          prJson === null
            ? '#!/bin/bash\nexit 1\n'
            : `#!/bin/bash\nif [[ "$*" == *"/collaborators/"* ]]; then printf '%s' '${authorPerm}'; else printf '%s' '${JSON.stringify(prJson)}'; fi\n`,
        );
        chmodSync(gh, 0o755);
        const out = join(dir, 'out.txt');
        writeFileSync(out, '');
        const stdout = execFileSync(
          'bash',
          ['-c', `${recheck.replace(/\n {10}/g, '\n')}\nprintf 'PASSED'`],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              PR: '7163',
              REPO: 'QwenLM/qwen-code',
              BRANCH: 'ci/some-branch',
              HEAD_REPO: 'maint-fork/qwen-code',
              WATERMARK: '2026-07-18T08:00:00Z',
              ROUND: '2',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              TAKEOVER_LABEL: 'autofix/takeover',
              SKIP_LABEL: 'autofix/skip',
              GITHUB_OUTPUT: out,
              GITHUB_TOKEN: 'x',
            },
            encoding: 'utf8',
          },
        );
        return {
          passed: stdout.endsWith('PASSED'),
          log: stdout,
          out: readFileSync(out, 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const pr = (over = {}) => ({
      state: 'OPEN',
      author: { login: 'qwen-code-dev-bot' },
      isCrossRepository: false,
      baseRefName: 'main',
      headRefName: 'ci/some-branch',
      labels: [],
      ...over,
    });
    // Healthy bot PR → proceeds, nothing written.
    const ok = runRecheck(pr());
    expect(ok.passed).toBe(true);
    expect(ok.out).not.toContain('stale=true');
    // Closed while queued → discards AND writes every output later gates
    // read (this is the assertion string pins cannot make).
    const closed = runRecheck(pr({ state: 'CLOSED' }));
    expect(closed.passed).toBe(false);
    expect(closed.out).toContain('stale=true');
    expect(closed.out).toContain('conflict=false');
    expect(closed.out).toContain('newest=2026-07-18T08:00:00Z');
    expect(closed.out).toContain('effective_round=2');
    // Live engagement labels: takeover exempts a human author, skip
    // withdraws consent even for the bot's own PR.
    expect(
      runRecheck(
        pr({
          author: { login: 'human' },
          labels: [{ name: 'autofix/takeover' }],
        }),
      ).passed,
    ).toBe(true);
    expect(runRecheck(pr({ author: { login: 'human' } })).passed).toBe(false);
    expect(
      runRecheck(pr({ labels: [{ name: 'autofix/skip' }] })).out,
    ).toContain('stale=true');
    // Fork heads: manageable with allow-edits + a fork author who holds write+
    // LIVE, PLUS either the takeover label (non-bot forks) OR bot authorship
    // (the bot's own fork needs no label). Anything less discards.
    // A bot fork with no allow-edits still discards.
    expect(runRecheck(pr({ isCrossRepository: true })).passed).toBe(false);
    // The bot's OWN fork with allow-edits is eligible WITHOUT a label — the
    // author check already exempts the bot, and the fork chain no longer
    // demands a label for it. (head repo matches the HEAD_REPO env.)
    const botFork = pr({
      isCrossRepository: true,
      maintainerCanModify: true,
      headRepositoryOwner: { login: 'maint-fork' },
      headRepository: { name: 'qwen-code' },
    });
    expect(runRecheck(botFork).passed).toBe(true);
    // Remove allow-edits and the same bot fork discards (cannot push).
    expect(runRecheck({ ...botFork, maintainerCanModify: false }).passed).toBe(
      false,
    );
    const forkPr = pr({
      isCrossRepository: true,
      maintainerCanModify: true,
      author: { login: 'maint-fork' },
      labels: [{ name: 'autofix/takeover' }],
      headRepositoryOwner: { login: 'maint-fork' },
      headRepository: { name: 'qwen-code' },
    });
    expect(runRecheck(forkPr).passed).toBe(true);
    expect(runRecheck({ ...forkPr, maintainerCanModify: false }).passed).toBe(
      false,
    );
    expect(runRecheck(forkPr, 'read').passed).toBe(false);
    // The base/branch invariants must remain REACHABLE for eligible forks:
    // the fork elif chain ends the ladder, so a retargeted or head-renamed
    // fork previously sailed through to a wrong-base push.
    expect(runRecheck({ ...forkPr, baseRefName: 'develop' }).passed).toBe(
      false,
    );
    expect(runRecheck({ ...forkPr, headRefName: 'renamed' }).passed).toBe(
      false,
    );
    // A fork renamed/transferred since the scan must not be fetched or
    // pushed at the stale path — moved or unresolved discards.
    expect(
      runRecheck({ ...forkPr, headRepositoryOwner: { login: 'somewhere' } })
        .passed,
    ).toBe(false);
    expect(runRecheck({ ...forkPr, headRepository: { name: '' } }).passed).toBe(
      false,
    );
    expect(runRecheck(pr({ headRefName: 'renamed' })).passed).toBe(false);
    // Retargeted off main while queued → discard (previously only pinned).
    expect(runRecheck(pr({ baseRefName: 'develop' })).passed).toBe(false);
    // A FAILED fetch discards too, but with an infra-distinct message so an
    // API outage is never misread as a PR-state change.
    const failed = runRecheck(null);
    expect(failed.passed).toBe(false);
    expect(failed.log).toContain('metadata fetch failed (API error)');
  });

  it('releases the dispatch-pending marker when the recheck discards a target', () => {
    // The discard exits BEFORE checkout, where the leg-side release lives, so
    // a discarded same-repo head would otherwise keep being skipped as
    // dispatch-pending for the full TTL with no leg coming — against the
    // re-emit promise its own comment makes. Replay the recheck block
    // VERBATIM with a recording gh stub: the release must fire on same-repo
    // discards and never where it cannot (fork heads were never stamped;
    // dry runs stamp nothing; a missing head sha has nothing to stamp).
    const recheck = prepareBranchAndFeedbackStep.match(
      /(PR_LIVE="\$\(gh pr view[\s\S]*?exit 0\n {10}fi)/,
    )?.[1];
    expect(recheck).toBeTruthy();
    // The live fetch carries the head sha the release stamps.
    expect(recheck).toContain(',headRefOid');
    expect(recheck).toContain(
      'LIVE_HEAD_OID="$(jq -r \'.headRefOid // ""\' <<< "${PR_LIVE}")"',
    );
    expect(recheck).toContain(
      'if [[ "${DRY_RUN}" != "true" && "${LIVE_XREPO}" == "false" && -n "${LIVE_HEAD_OID}" ]]; then',
    );
    const runReleaseRecheck = (prJson, { dryRun = 'false' } = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-release-'));
      try {
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            `if [[ "$*" == *"/collaborators/"* ]]; then printf '%s' 'write';`,
            `elif [[ "$1" == "api" && "$2" == repos/*/statuses/* ]]; then echo "API $*" >> '${join(dir, 'writes.log')}';`,
            `else printf '%s' '${JSON.stringify(prJson)}'; fi`,
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        writeFileSync(join(dir, 'writes.log'), '');
        const out = join(dir, 'out.txt');
        writeFileSync(out, '');
        const stdout = execFileSync(
          'bash',
          ['-c', `${recheck.replace(/\n {10}/g, '\n')}\nprintf 'PASSED'`],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              PR: '7163',
              REPO: 'QwenLM/qwen-code',
              BRANCH: 'ci/some-branch',
              HEAD_REPO: 'QwenLM/qwen-code',
              WATERMARK: '2026-07-18T08:00:00Z',
              ROUND: '2',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              TAKEOVER_LABEL: 'autofix/takeover',
              SKIP_LABEL: 'autofix/skip',
              DISPATCH_STATUS_CONTEXT: 'qwen-autofix/dispatch-pending',
              DRY_RUN: dryRun,
              GITHUB_OUTPUT: out,
              GITHUB_TOKEN: 'x',
            },
            encoding: 'utf8',
          },
        );
        return {
          passed: stdout.endsWith('PASSED'),
          out: readFileSync(out, 'utf8'),
          writes: readFileSync(join(dir, 'writes.log'), 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const pr = (over = {}) => ({
      state: 'OPEN',
      author: { login: 'qwen-code-dev-bot' },
      isCrossRepository: false,
      baseRefName: 'main',
      headRefName: 'ci/some-branch',
      headRefOid: 'deadbeefcafe',
      labels: [],
      ...over,
    });
    // Same-repo discard → the marker is released on the live head.
    const closed = runReleaseRecheck(pr({ state: 'CLOSED' }));
    expect(closed.passed).toBe(false);
    expect(closed.out).toContain('stale=true');
    expect(closed.writes).toContain(
      'API api repos/QwenLM/qwen-code/statuses/deadbeefcafe -X POST',
    );
    expect(closed.writes).toContain('state=success');
    expect(closed.writes).toContain('context=qwen-autofix/dispatch-pending');
    // A skip-label discard releases too (same-repo).
    expect(
      runReleaseRecheck(pr({ labels: [{ name: 'autofix/skip' }] })).writes,
    ).toContain('statuses/deadbeefcafe');
    // Fork discard → no release: fork heads were never stamped.
    expect(
      runReleaseRecheck(
        pr({ isCrossRepository: true, author: { login: 'human' } }),
      ).writes,
    ).toBe('');
    // Dry run → no release: no stamp was ever written.
    expect(
      runReleaseRecheck(pr({ state: 'CLOSED' }), { dryRun: 'true' }).writes,
    ).toBe('');
    // Missing head sha → nothing to stamp.
    expect(
      runReleaseRecheck(pr({ state: 'CLOSED', headRefOid: '' })).writes,
    ).toBe('');
    // Healthy target passes through WITHOUT a release here — the
    // checkout-path release owns that stamp.
    const ok = runReleaseRecheck(pr());
    expect(ok.passed).toBe(true);
    expect(ok.writes).toBe('');
  });

  it('falls back to existing issue backlog only when review has no target', () => {
    expect(issueAutofixJob).toContain("needs: ['route', 'review-scan']");
    // Anchor the job `if` opening: a bare toContain('always()') is also
    // satisfied by step-level always()s elsewhere in the job.
    expect(issueAutofixJob).toContain(
      "if: |-\n      ${{\n        always() &&\n        needs.route.outputs.do_issue == 'true' &&",
    );
    expect(issueAutofixJob).toContain("needs.review-scan.result == 'success'");
    expect(issueAutofixJob).toContain(
      "github.event_name != 'schedule' || (needs.review-scan.result == 'success' && needs.review-scan.outputs.has_targets != 'true' && needs.review-scan.outputs.enum_failed != 'true')",
    );
    expect(findCandidateIssuesStep).toContain('OPEN_AUTOFIX_PR_COUNT');
    expect(findCandidateIssuesStep).toContain('MAX_OPEN_AUTOFIX_PRS');
    expect(findCandidateIssuesStep).toContain('isCrossRepository');
    expect(findCandidateIssuesStep).toContain(
      'open autofix PR(s) already exist; WIP limit is ${MAX_OPEN_AUTOFIX_PRS}',
    );
  });

  it('routes submitted review events only for trusted managed PRs', () => {
    expect(routeStep).toContain('PR_AUTHOR');
    expect(routeStep).toContain('PR_NUMBER_EVENT');
    expect(routeStep).toContain(
      'if [[ "${EVENT_NAME}" == \'pull_request_review\' ]]; then',
    );
    // In-repo PRs are managed only when the bot authored them. Forks are not
    // managed from this event at all — it carries no repository secrets, so
    // nothing downstream of it could authenticate ('declines fork PRs at the
    // real-time review trigger' replays that).
    expect(routeStep).toContain('"${PR_AUTHOR}" == "${AUTOFIX_BOT}"');
    expect(routeStep).toContain('"${PR_HEAD_REPO}" == "${REPO}"');
    expect(routeStep).toContain('"${PR_BASE_REF}" != "main"');
    expect(routeStep).toContain(
      'ROUTE_PR="$(sanitize_number "${PR_NUMBER_EVENT}")',
    );
    expect(routeStep).toContain(
      "review event ignored: PR author '${PR_AUTHOR}' is not ${AUTOFIX_BOT}",
    );
    expect(routeStep).toContain(
      'fork review noted for #${PR_NUMBER_EVENT} — this event carries no repository secrets',
    );
  });

  it('keeps label-triggered issue routing guarded and diagnosable', () => {
    expect(workflow).toContain("issues:\n    types:\n      - 'labeled'");
    expect(workflow).toContain("      - 'assigned'");
    expect(workflow).toContain(
      "ISSUE_LABELS_JSON: '${{ toJSON(github.event.issue.labels.*.name) }}'",
    );
    expect(workflow).toContain(
      "SENDER_LOGIN: '${{ github.event.sender.login }}'",
    );
    expect(workflow).toContain(
      "ASSIGNEE_LOGIN: '${{ github.event.assignee.login }}'",
    );
    expect(workflow).toContain("permissions:\n      contents: 'read'");
    // Route concurrency: cron ticks share one group and supersede each other,
    // but dispatches and review/issue events get unique per-run groups — a
    // shared cancel-in-progress group let any newer event kill pending full
    // scans while route jobs sat queued behind runner backlog.
    // Per-TARGET keys: cron ticks coalesce with each other; review events
    // coalesce per PR (near-simultaneous reviews on one PR route once, without
    // events on OTHER PRs cancelling this one); issue events per issue;
    // dispatches unique and never cancelled — fork-bridge dispatches
    // included: `source` is a public workflow_dispatch input, so no dispatch
    // may claim trusted per-PR coalescing by asserting an origin; fork-review
    // bursts coalesce upstream instead (the signal per PR, the bridge per
    // conclusion+head).
    expect(routeJob).toContain("'qwen-autofix-route-cron'");
    expect(routeJob).toContain(
      "format('qwen-autofix-route-pr-{0}', github.event.pull_request.number)",
    );
    expect(routeJob).toContain(
      "format('qwen-autofix-route-issue-{0}', github.event.issue.number)",
    );
    expect(routeJob).toContain(
      "format('qwen-autofix-route-{0}', github.run_id)",
    );
    // The public `source` marker must not buy any dispatch a shared group or
    // cancellation rights: pin the forkbridge branch OUT (order-blind
    // substring pins cannot see a re-added disjunct before the run-id
    // fallback, but an absent one cannot hide).
    expect(routeJob).not.toContain('forkbridge');
    expect(routeJob).not.toContain("inputs.source == 'fork-bridge'");
    expect(routeJob).toContain(
      "cancel-in-progress: |-\n        ${{ github.event_name != 'workflow_dispatch' }}",
    );
    expect(routeJob).not.toContain("group: 'qwen-autofix-route'");
    // The per-PR group is entered BEFORE any step runs, so only reviews whose
    // payload already looks trusted may share it — an arbitrary commenter's
    // review would otherwise cancel a queued legitimate route and then die in
    // 'Decide phases'. Untrusted payloads get a run-unique group; the real
    // permission gate stays inside the job. The literal association list must
    // mirror TRUSTED_ASSOC and the login must mirror REVIEW_BOT.
    expect(routeJob).toContain(
      'contains(fromJSON(\'["OWNER", "MEMBER", "COLLABORATOR"]\'), github.event.review.author_association)',
    );
    expect(routeJob).toContain(
      "github.event.review.user.login == 'qwen-code-review-bot'",
    );
    // The load-bearing STRUCTURE, not just substrings: the trust || is
    // parenthesized and the whole clause gates the per-PR format. Without
    // the parens, Actions' && binding tighter than || would hand every
    // OWNER/MEMBER/COLLABORATOR review the run-unique group and the
    // review-bot the per-PR group unconditionally.
    expect(routeJob).toContain(
      "(github.event_name == 'pull_request_review' && (contains(fromJSON('[\"OWNER\", \"MEMBER\", \"COLLABORATOR\"]'), github.event.review.author_association) || github.event.review.user.login == 'qwen-code-review-bot') && format('qwen-autofix-route-pr-{0}', github.event.pull_request.number))",
    );
    expect(workflow).toContain(
      'TRUSTED_ASSOC: \'["OWNER", "MEMBER", "COLLABORATOR"]\'',
    );
    expect(workflow).toContain("REVIEW_BOT: 'qwen-code-review-bot'");
    expect(workflow).toContain(
      'gh api "repos/${REPO}/collaborators/${SENDER_LOGIN}/permission"',
    );
    expect(workflow).toContain(
      '::warning::Permission API call failed for ${SENDER_LOGIN}: ${api_error}',
    );
    expect(workflow).toContain(
      '::notice::Issue #${ISSUE_NUMBER:-n/a} needs both ${READY_FOR_AGENT_LABEL} and ${AUTOFIX_APPROVED_LABEL} before autofix can run.',
    );
    expect(workflow).toContain("${sender_permission}\" == 'write'");
    expect(workflow).toContain("${sender_permission}\" == 'maintain'");
    expect(workflow).toContain("${sender_permission}\" == 'admin'");
    expect(workflow).toContain(
      "sender_permission='${sender_permission:-none}'",
    );
    expect(workflow).toContain(
      '[[ "${ISSUE_LABEL}" == "${READY_FOR_AGENT_LABEL}" || "${ISSUE_LABEL}" == "${BUG_LABEL}" || "${ISSUE_LABEL}" == "${AUTOFIX_APPROVED_LABEL}" ]] && label_is_trigger=true',
    );
    expect(workflow).toContain(
      '[[ "${ASSIGNEE_LOGIN}" == "${AUTOFIX_BOT}" ]] && label_is_trigger=true',
    );
    expect(routeStep).not.toContain('ROUTE_ISSUE="${ISSUE_NUMBER}"');
    expect(workflow).toContain(
      'issue event ignored: state_open=$([[ "${ISSUE_STATE}" == \'open\' ]]',
    );
    expect(workflow).toContain('bug=${issue_is_bug}');
    expect(workflow).toContain('ready=${issue_is_ready}');
    expect(workflow).toContain('approved=${issue_is_approved}');
    expect(workflow).toContain('trigger_label=${label_is_trigger}');
    expect(workflow).toContain('trigger_label=false label=');
    expect(workflow).toContain('sender_trusted=${sender_is_trusted}');
    expect(workflow).toContain(
      '_late_ready="$(jq -r --arg l "${READY_FOR_AGENT_LABEL}"',
    );
    expect(workflow).toContain(
      '_late_approved="$(jq -r --arg l "${AUTOFIX_APPROVED_LABEL}"',
    );
    expect(workflow).toContain(
      'if [[ "${ISSUE_STATE}" == \'open\' && "${_late_ready}" == \'true\' && "${_late_approved}" == \'true\' && "${sender_is_trusted}" == \'true\' ]]; then',
    );
    // Issue-phase mutual exclusion: forced dispatches key per issue, label
    // events key on the payload issue, and every scan-and-pick run (cron or
    // unforced dispatch) shares ONE group. A run-unique fallback here let two
    // overlapping scans double-claim the same issue — the claim recheck runs
    // after assess and only narrows the race to the short gap between the
    // recheck and the claim's label write; it does not close it. GitHub
    // evaluates concurrency before the job `if`, but after `needs`, so the
    // group is gated on the job `if`'s runnability predicate plus a dry-run
    // exclusion: keyed-group occupants must CLAIM, and dry runs are
    // if-runnable yet skip Claim/Publish, so they get a run-unique group
    // just like never-runnable runs and cannot supersede a pending
    // target-keyed run. The right edge is anchored to
    // cancel-in-progress because the value is a folded block scalar — a
    // run-unique suffix appended as a continuation line would also become
    // part of the group value while a trailing-newline anchor stayed green.
    expect(issueAutofixJob).toContain(
      "group: >-\n        ${{ needs.route.outputs.do_issue == 'true' && needs.route.outputs.dry_run != 'true' && (github.event_name != 'schedule' || (needs.review-scan.result == 'success' && needs.review-scan.outputs.has_targets != 'true' && needs.review-scan.outputs.enum_failed != 'true')) && format('qwen-autofix-issue-{0}', needs.route.outputs.issue_number || github.event.issue.number || 'scheduled') || format('qwen-autofix-issue-run-{0}', github.run_id) }}\n      cancel-in-progress: false",
    );
    expect(issueAutofixJob).not.toContain('|| github.run_id }}');
    // The group identity and the scan step's FORCED_ISSUE env are
    // load-bearingly coupled: both must resolve to the same issue on every
    // trigger path, or runs aimed at one issue land in different groups and
    // the double-claim race reopens while every literal pin above stays
    // green. Assert the two expressions equal so neither side can drift
    // alone.
    const groupKeyedOn = issueAutofixJob.match(
      /format\('qwen-autofix-issue-\{0\}', (.+?) \|\| 'scheduled'\)/,
    )?.[1];
    const forcedIssueSource = issueAutofixJob.match(
      /forced_issue: '\$\{\{ (.+?) \}\}'/,
    )?.[1];
    expect(groupKeyedOn).toBeTruthy();
    expect(groupKeyedOn).toBe(forcedIssueSource);
    expect(findCandidateIssuesStep).toContain(
      "FORCED_ISSUE: '${{ inputs.forced_issue }}'",
    );
    // The gate duplicated into the group expression must stay equal to the
    // job `if` predicate minus `always() &&` (anchored where the job `if`
    // opens), plus the dry-run exclusion the `if` does not need — dry runs
    // execute but never claim, so they must not enter a keyed group: the
    // gate clause now occurs on both sides, so the literal pins of it are
    // satisfied by the group copy even if the `if:`-side occurrence drifts.
    const normalize = (text) => text.replace(/\s+/g, ' ').trim();
    const ifPredicate = normalize(
      issueAutofixJob.match(/if: \|-\n\s*\$\{\{\n([\s\S]*?)\n\s*\}\}/)?.[1] ??
        '',
    ).replace(/^always\(\) && /, '');
    const gatePredicate = normalize(
      issueAutofixJob.match(
        /group: >-\n\s*\$\{\{\s*(.+?)\s*&& format\('qwen-autofix-issue-\{0\}'/,
      )?.[1] ?? '',
    );
    expect(ifPredicate).toBeTruthy();
    expect(gatePredicate).toBe(
      ifPredicate.replace(
        "needs.route.outputs.do_issue == 'true' && ",
        "needs.route.outputs.do_issue == 'true' && needs.route.outputs.dry_run != 'true' && ",
      ),
    );
    // Dry runs get run-unique groups above because they never claim — that
    // invariant rests on these step `if:` gates, which nothing else asserts:
    // dropping the clause from either gate lets a dry run and a scheduled
    // real run claim the same issue while every group pin stays green.
    expect(issueAutofixJob).toContain(
      "dry_run: '${{ needs.route.outputs.dry_run }}'",
    );
    expect(claimIssueStep).toContain("inputs.dry_run != 'true'");
    expect(publishPrStep).toContain("inputs.dry_run != 'true'");
    expect(findCandidateIssuesStep).toContain(
      '(.labels // []) | map(.name) as $labels | ($labels | index($ready))',
    );
    expect(findCandidateIssuesStep).toContain(
      '[[ "${EVENT_NAME}" != \'workflow_dispatch\' ]] && ! jq -e',
    );
    expect(workflow).toContain(
      'if [[ "${EVENT_NAME}" == \'workflow_dispatch\' && ( -z "${PHASE}" || "${PHASE}" == \'auto\' ) ]]; then',
    );
    expect(routeStep).toContain(
      '[[ -n "${ROUTE_ISSUE}" && -z "${ROUTE_PR}" ]] && DO_ISSUE=true && DO_REVIEW=false',
    );
    expect(routeStep).toContain(
      '[[ -n "${ROUTE_PR}" && -z "${ROUTE_ISSUE}" ]] && DO_ISSUE=false && DO_REVIEW=true',
    );
    expect(routeStep).toContain(
      '[[ -n "${ROUTE_ISSUE}" && -n "${ROUTE_PR}" ]] && DO_ISSUE=true && DO_REVIEW=true',
    );
    expect(routeStep).not.toContain(
      '[[ "${EVENT_NAME}" == \'workflow_dispatch\' && -n "${ROUTE_ISSUE}" && -z "${ROUTE_PR}" ]] && DO_ISSUE=true && DO_REVIEW=false',
    );
    expect(findCandidateIssuesStep).toContain(
      'is missing ${READY_FOR_AGENT_LABEL}; skipping.',
    );
    expect(findCandidateIssuesStep).toContain(
      'is missing ${AUTOFIX_APPROVED_LABEL}; skipping.',
    );
    expect(workflow).toContain('"${issue_is_approved}" == \'true\'');
    expect(claimIssueStep).toContain(
      '--remove-label "${AUTOFIX_APPROVED_LABEL}"',
    );
    expect(allAutofixWorkflows).not.toContain(
      "contains(github.event.issue.labels.*.name, 'type/bug')",
    );
    expect(allAutofixWorkflows).not.toContain(
      "contains(github.event.issue.labels.*.name, 'status/ready-for-agent')",
    );
    expect(allAutofixWorkflows).not.toContain(
      'github.event.sender.author_association',
    );
    expect(issueWorkflow).toContain(
      "READY_FOR_AGENT_LABEL: 'status/ready-for-agent'",
    );
  });

  it('engages and releases PRs through maintainer labels driving the takeover lifecycle', () => {
    // Applying autofix/takeover (GitHub triage+ only — the permission gate
    // is GitHub's own) summons the loop onto a PR, human-authored included;
    // removing it releases the PR. autofix/skip opts any PR out everywhere
    // and wins over takeover. No comment-triggered command is introduced.
    expect(workflow).toContain("TAKEOVER_LABEL: 'autofix/takeover'");
    expect(workflow).toContain("SKIP_LABEL: 'autofix/skip'");
    // Label events share the per-PR route group (the whole event class is
    // triage-gated), while review events need a trusted-looking payload —
    // the group is entered before any step runs.
    // Only the takeover label itself shares the per-PR group — an
    // unrelated label changed in the same batch must not cancel a queued
    // takeover route.
    // Label events live in their OWN per-PR group (label-{N}) — a review
    // and a label toggle on the same PR must never cancel each other — and
    // non-takeover label events are filtered at the JOB gate so a triage
    // labeling session burns no runner slots at all.
    expect(routeJob).toContain(
      "github.event_name == 'pull_request' && github.event.label.name == 'autofix/takeover' && format('qwen-autofix-route-label-{0}', github.event.pull_request.number)",
    );
    expect(routeJob).toContain(
      "(github.event_name != 'pull_request' || github.event.label.name == 'autofix/takeover')",
    );
    // Command bursts coalesce in their own per-PR group — never sharing
    // (or cancelling) review routes, and pending-slot replacement keeps
    // latest-intent semantics.
    expect(routeJob).toContain(
      'github.event_name == \'issue_comment\' && contains(fromJSON(\'["OWNER", "MEMBER", "COLLABORATOR"]\'), github.event.comment.author_association) && format(\'qwen-autofix-route-cmd-{0}\', github.event.issue.number)',
    );
    expect(routeJob).toContain(
      'contains(fromJSON(\'["OWNER", "MEMBER", "COLLABORATOR"]\'), github.event.review.author_association)',
    );
    // Decide gates: takeover only for open in-repo main-targeting PRs; fork
    // label events carry no secrets, so they are logged and dropped.
    expect(routeStep).toContain('→ review phase (takeover)');
    // Fork label events (no secrets) note the takeover for the next
    // scheduled scan instead of dropping it.
    expect(routeStep).toContain('fork takeover noted for #${PR_NUMBER_EVENT}');
    expect(routeStep).toContain('is not open');
    expect(routeStep).toContain('→ released');
    // Every toggle produces a visible bilingual ack via the PAT-verified bot
    // identity.
    expect(workflow).toContain(
      "takeover_ack: '${{ steps.decide.outputs.takeover_ack }}'",
    );
    expect(workflow).toContain("${{ needs.route.outputs.takeover_ack != '' }}");
    expect(workflow).toContain('<!-- takeover-ack engaged -->');
    expect(workflow).toContain('<!-- takeover-ack released -->');
    // Every takeover-flow comment is bilingual with COLLAPSED Chinese, and
    // EVERY body proves it individually (a global count alone could balance
    // one lost Chinese section against a duplicate elsewhere): engage,
    // honest bot-PR release, skip-labeled bot-PR release, human-PR
    // release, re-arm, fork allow-edits refusal, two skip-blocked refusals,
    // the label-path non-main base refusal, the command-path non-main base
    // refusal, the takeover cap pause, the standard-mode cap pause, the
    // forced-dispatch cap refusal, the command-path direct engage ack (the
    // labeled event has been observed to not fire — #7999, #8002 — so the
    // command acks itself), the command-path direct release acks (all three
    // variants, mirroring the ack job — a loud add next to a mute stop
    // would re-create the lost-event ambiguity on the release side), and
    // the scan-side first-pickup engage ack (fork label events carry no
    // secrets, so the scan anchors the window itself), and the
    // command-path release-failed ack (a failed release must say so — a
    // 'released' marker would record a release that never happened).
    const ackBodies = workflow.match(
      /printf '[^']*takeover-(?:ack|cap)[^']*'/g,
    );
    expect(ackBodies).toHaveLength(20);
    for (const body of ackBodies) {
      expect(body).toContain('<summary>中文说明</summary>');
    }
    // Skip wins over takeover at ACK time too — engaging or re-arming a
    // skip-labeled PR refuses instead of posting a bogus window anchor.
    expect(
      workflow.split('<!-- takeover-ack skip-blocked -->').length - 1,
    ).toBe(2);
    // Releasing a BOT-authored PR tells the truth: standard management
    // continues; only takeover mode (the raised cap) ends.
    expect(workflow).toContain('Takeover mode ended');
    expect(workflow).toContain('STANDARD bot management continues');
    // The three release acks are duplicated VERBATIM between the command
    // path (REL_BODY) and the ack job (BODY) — indentation and the variable
    // name are the only differences. A wording change must land in BOTH, or
    // users see divergent release messages depending on whether they used
    // `/takeover stop` or removed the label. No other test guards this
    // cross-site identity: pin that each of the three variants appears
    // exactly twice and that the two copies are byte-identical.
    const releaseBodies =
      workflow.match(
        /printf '👋[^']*takeover-ack released[^']*'(?: "\$\{[A-Z_]+\}")+/g,
      ) ?? [];
    expect(releaseBodies).toHaveLength(6);
    const releaseCounts = new Map();
    for (const body of releaseBodies) {
      releaseCounts.set(body, (releaseCounts.get(body) ?? 0) + 1);
    }
    expect(releaseCounts.size).toBe(3);
    for (const count of releaseCounts.values()) {
      expect(count).toBe(2);
    }
    // Commands are serialized per PR — an older /takeover can never land
    // after a newer /takeover stop read the unlabeled state.
    expect(workflow).toContain(
      "group: 'qwen-autofix-takeover-cmd-${{ needs.route.outputs.cmd_pr }}'",
    );
    // R11-2: ack runs serialize per PR the same way, so a delayed engaged
    // ack queues behind the newer cycle's ack and its staleness read sees
    // that ack's marker.
    expect(workflow).toContain(
      "group: 'qwen-autofix-takeover-ack-${{ needs.route.outputs.ack_pr }}'",
    );
    // Fork PRs can never produce a red ack run or a stuck label: the
    // unlabeled branch log-and-drops forks (fork pull_request events carry
    // no secrets, so emitting the ack would fail the PAT identity check),
    // and the command job — which DOES have secrets — refuses forks up
    // front with an explanation instead of toggling the label.
    expect(routeStep).toContain('takeover release ignored: PR is a fork');
    // Fork PRs with allow-edits ARE manageable now; only a fork WITHOUT
    // maintainer-edit access refuses (with the actionable ask).
    expect(workflow).toContain(
      'takeover command refused: fork PR #${PR} without maintainer-edit access',
    );
    expect(workflow).toContain('Allow edits from maintainers');
    expect(workflow).toContain('<!-- takeover-ack fork-refused -->');
    // Convention: every write verifies the PAT identity first — including
    // the scan's cap notice (a foreign login would defeat the dedup and
    // repost every scan).
    expect(reviewScanJob).toContain('SCAN_BOT_ACTOR');
    expect(reviewScanJob).toContain(
      'cap-paused notice skipped: PAT authenticates as',
    );
    expect(workflow).toMatch(
      /takeover-ack:[\s\S]*?CI_DEV_BOT_PAT identity[\s\S]*?gh pr comment "\$\{PR\}"/,
    );
    // The ack's state read fails CLOSED like the command job: empty
    // metadata would default HAS_SKIP false and post a wrong "engaged" ack
    // on a skip-labeled PR during a transient API failure.
    expect(workflow).toContain(
      'could not read PR #${PR} state for takeover ack',
    );
    expect(workflow).not.toContain(
      `--json labels,author 2> /dev/null || echo '{}'`,
    );
  });

  it('behaviorally selects candidates across bot and takeover PRs with skip winning', () => {
    // Extract the candidate-selection jq VERBATIM (drift fails the test) and
    // replay it: bot PRs and takeover-labeled PRs merge and dedupe; a
    // skip-labeled PR disappears even when takeover is also present; fork
    // heads never qualify.
    const candProgram = reviewScanJob
      .match(
        /CANDIDATES="\$\(jq -rs --arg skip "\$\{SKIP_LABEL\}" --argjson off "\$\{ROT_OFF\}" \\\n\s+'([\s\S]*?)' \\\n/,
      )?.[1]
      ?.replace(/\n {15}/g, '\n');
    expect(candProgram).toBeTruthy();
    const pick = (bots, takeovers, off = 0) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-cand-'));
      try {
        writeFileSync(join(dir, 'bots.json'), JSON.stringify(bots));
        writeFileSync(join(dir, 'takeovers.json'), JSON.stringify(takeovers));
        return execFileSync(
          'jq',
          [
            '-rs',
            '--arg',
            'skip',
            'autofix/skip',
            '--argjson',
            'off',
            String(off),
            candProgram,
            join(dir, 'bots.json'),
            join(dir, 'takeovers.json'),
          ],
          { encoding: 'utf8' },
        )
          .trim()
          .split('\n')
          .filter(Boolean);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const pr = (number, labels = [], fork = false) => ({
      number,
      headRefName: `b${number}`,
      isCrossRepository: fork,
      labels: labels.map((name) => ({ name })),
    });
    expect(
      pick(
        [pr(1), pr(2, ['autofix/skip'])],
        [
          pr(3, ['autofix/takeover']),
          pr(1),
          pr(4, ['autofix/takeover'], true),
          pr(5, ['autofix/takeover', 'autofix/skip']),
        ],
      ),
    ).toEqual(['3', '1']);
    expect(pick([], [])).toEqual([]);
    // Rotation: offset 1 starts one past the newest, wrapping — so the
    // oldest tail is reached within pool/budget scans instead of never.
    expect(pick([pr(1), pr(2)], [], 1)).toEqual(['1', '2']);
    // Fork candidates are unioned from TWO sources: the bot's own forks
    // (bot-prs.json is --author AUTOFIX_BOT, so a fork there is the bot's own
    // work and needs NO label) and takeover-LABELED forks (takeover-prs.json,
    // any eligible author). Both require allow-edits and no skip; the author's
    // live write+ gate runs in bash.
    const forkSel = reviewScanJob
      .match(
        /done < <\(jq -rs --arg skip "\$\{SKIP_LABEL\}" '([\s\S]*?)' \\\n\s+"\$\{WORKDIR\}\/bot-prs\.json" "\$\{WORKDIR\}\/takeover-prs\.json"\)/,
      )?.[1]
      ?.replace(/\n {14}/g, '\n');
    expect(forkSel).toBeTruthy();
    const forkRows = execFileSync(
      'jq',
      ['-rs', '--arg', 'skip', 'autofix/skip', forkSel],
      {
        encoding: 'utf8',
        input:
          // bot-prs.json (all --author qwen-code-dev-bot)
          JSON.stringify([
            {
              number: 20,
              isCrossRepository: true,
              maintainerCanModify: true,
              labels: [], // no label — admitted anyway, it's the bot's own fork
              author: { login: 'qwen-code-dev-bot' },
            },
            {
              number: 19,
              isCrossRepository: true,
              maintainerCanModify: false, // no allow-edits — the bot cannot push
              labels: [],
              author: { login: 'qwen-code-dev-bot' },
            },
            {
              number: 18,
              isCrossRepository: false, // in-repo bot PR — not a fork candidate
              maintainerCanModify: true,
              labels: [],
              author: { login: 'qwen-code-dev-bot' },
            },
          ]) +
          // takeover-prs.json (--label autofix/takeover)
          JSON.stringify([
            {
              number: 9,
              isCrossRepository: true,
              maintainerCanModify: true,
              labels: [{ name: 'autofix/takeover' }],
              author: { login: 'maint-a' },
            },
            {
              number: 7,
              isCrossRepository: true,
              maintainerCanModify: true,
              labels: [{ name: 'autofix/takeover' }, { name: 'autofix/skip' }],
              author: { login: 'maint-c' },
            },
          ]),
      },
    )
      .trim()
      .split('\n');
    // unique_by(.number) sorts ascending: the labeled human fork (#9) and the
    // bot's own unlabeled fork (#20); #19 (no allow-edits), #18 (in-repo), and
    // #7 (skip) are dropped.
    expect(forkRows).toEqual(['9\tmaint-a', '20\tqwen-code-dev-bot']);
    expect(reviewScanJob).toContain('fork takeover candidate #${FPR} admitted');
    // Fork plumbing: the target carries its head repo; prepare fetches the
    // fork branch (origin has no copy) and the report pushes back via
    // allow-edits.
    expect(workflow).toContain("HEAD_REPO: '${{ matrix.target.head_repo }}'");
    expect(reviewScanJob).toContain('head_repo: $hr');
    expect(workflow).toContain(
      'git -c http.sslVerify=true -c credential.helper= fetch "https://github.com/${HEAD_REPO}.git" "refs/heads/${BRANCH}"',
    );
    expect(workflowWithScripts).toContain(
      'PUSH_URL="https://github.com/${HEAD_REPO}.git"',
    );
    expect(workflowWithScripts).toContain(
      'git_auth push --no-verify "${PUSH_URL}" "${PUSH_SHA}:refs/heads/${BRANCH}"',
    );
    // The allow-edits grant rides the classic-PAT path only — prepare must
    // prove push access BEFORE an agent round is spent, discarding
    // gracefully instead of 403ing at the report step.
    // Require the git -c form, not a bare `git push` (which a plain
    // `push --no-verify …` match would still satisfy): the host-scoped
    // credential prefix must immediately precede the push.
    expect(workflow).toMatch(
      /git -c http\.sslVerify=true -c credential\.helper= -c credential\."https:\/\/github\.com"\.helper=[^\n]*\n\s+push --no-verify --dry-run "https:\/\/github\.com\/\$\{HEAD_REPO\}\.git"/,
    );
    expect(workflow).toContain('fork push preflight failed');
    // First-pickup engage ack anchors the window when the label path could
    // not (fork events carry no secrets), author-filtered-deduped,
    // identity-verified, with ic.json re-fetched so the same scan counts
    // under the fresh key.
    expect(reviewScanJob).toContain('takeover-ack engaged');
    expect(reviewScanJob).toContain('ic re-fetch after engage ack failed');
    // The re-fetch must stay ATOMIC — write ic.next.json, then mv it onto
    // ic.json only when the whole pipeline succeeded: ic.json already holds
    // a successful full fetch, and a direct redirect truncates it BEFORE the
    // pipeline runs, so a mid-stream jq failure would leave 0 bytes —
    // MARKERS on empty input exits 0 with '' and the round cap silently
    // resets. The other pins (--paginate count, normalizer count,
    // not.toContain('--paginate > ')) all survive a 'simplification' to
    // '> ic.json' under the if-guard, so pin the temp-file + swap shape.
    expect(reviewScanJob).toMatch(
      /issues\/\$\{PR\}\/comments" --paginate\s*\\?\s*\|\s*jq -s 'add \/\/ \[\]' > "\$\{WORKDIR\}\/ic\.next\.json"; then\s+mv "\$\{WORKDIR\}\/ic\.next\.json" "\$\{WORKDIR\}\/ic\.json"/,
    );
    // Behavioral, against real bash + jq: the truncation race the atomic
    // pattern defends against. A direct redirect destroys the prior good
    // fetch when the stream is truncated mid-page; the temp-file pattern
    // keeps it on failure and still swaps in a fresh copy on success.
    const priorFetch = JSON.stringify([
      { user: { login: 'bot' }, body: 'prior fetch', id: 1 },
    ]);
    const truncatedStream = '[{"id":2'; // network cut mid-page
    const atomicRefetch =
      "if jq -s 'add // []' > ic.next.json; then mv ic.next.json ic.json; fi";
    const atomicDir = mkdtempSync(join(tmpdir(), 'autofix-ic-atomic-'));
    try {
      writeFileSync(join(atomicDir, 'ic.json'), priorFetch);
      // jq fails on the truncated stream…
      expect(() =>
        execFileSync('bash', ['-c', "jq -s 'add // []' > ic.json"], {
          cwd: atomicDir,
          input: truncatedStream,
        }),
      ).toThrow();
      // …but only after the redirect already zeroed the good fetch.
      expect(readFileSync(join(atomicDir, 'ic.json'), 'utf8')).toBe('');
      writeFileSync(join(atomicDir, 'ic.json'), priorFetch);
      execFileSync('bash', ['-c', atomicRefetch], {
        cwd: atomicDir,
        input: truncatedStream,
      });
      expect(readFileSync(join(atomicDir, 'ic.json'), 'utf8')).toBe(priorFetch);
      const freshFetch = JSON.stringify([{ id: 3 }]);
      execFileSync('bash', ['-c', atomicRefetch], {
        cwd: atomicDir,
        input: freshFetch,
      });
      expect(
        JSON.parse(readFileSync(join(atomicDir, 'ic.json'), 'utf8')),
      ).toEqual([{ id: 3 }]);
    } finally {
      rmSync(atomicDir, { recursive: true, force: true });
    }
    // Ack dedup is author-filtered (a forged human marker must not suppress
    // the real ack) and re-armable: a takeover-label application newer than
    // the latest bot ack posts a fresh ack, resetting the round window.
    const ackTsProgram = reviewScanJob
      .match(
        /LAST_ENGAGE_ACK_TS="\$\(jq -rs --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' "\$\{WORKDIR\}\/ic\.json"\)"/,
      )?.[1]
      ?.replace(/\n {16}/g, '\n');
    expect(ackTsProgram).toBeTruthy();
    // Two concatenated page-documents, the true latest in page 2 — proves
    // the slurp handles gh api --paginate output past 100 comments.
    const ackTs = execFileSync(
      'jq',
      ['-rs', '--arg', 'ab', 'bot', ackTsProgram],
      {
        encoding: 'utf8',
        input:
          JSON.stringify([
            {
              user: { login: 'bot' },
              body: 'x <!-- takeover-ack engaged -->',
              created_at: '2026-07-01T00:00:00Z',
            },
            {
              user: { login: 'mallory' },
              body: 'fake <!-- takeover-ack engaged -->',
              created_at: '2026-07-05T00:00:00Z',
            },
          ]) +
          JSON.stringify([
            {
              user: { login: 'bot' },
              body: 'y <!-- takeover-ack engaged -->',
              created_at: '2026-07-03T00:00:00Z',
            },
            {
              user: { login: 'bot' },
              body: 'released <!-- takeover-ack released -->',
              created_at: '2026-07-04T00:00:00Z',
            },
          ]),
      },
    ).trim();
    expect(ackTs).toBe('2026-07-03T00:00:00Z');
    const labeledTsProgram = reviewScanJob
      .match(
        /LAST_LABELED_TS="\$\(jq -rs --arg lb "\$\{TAKEOVER_LABEL\}" '([\s\S]*?)' "\$\{WORKDIR\}\/pr-events\.json"\)"/,
      )?.[1]
      ?.replace(/\n {16}/g, '\n');
    expect(labeledTsProgram).toBeTruthy();
    const labeledTs = execFileSync(
      'jq',
      ['-rs', '--arg', 'lb', 'autofix/takeover', labeledTsProgram],
      {
        encoding: 'utf8',
        input:
          JSON.stringify([
            {
              event: 'labeled',
              label: { name: 'autofix/takeover' },
              created_at: '2026-07-02T00:00:00Z',
            },
            {
              event: 'labeled',
              label: { name: 'other' },
              created_at: '2026-07-09T00:00:00Z',
            },
          ]) +
          JSON.stringify([
            {
              event: 'unlabeled',
              label: { name: 'autofix/takeover' },
              created_at: '2026-07-08T00:00:00Z',
            },
            {
              event: 'labeled',
              label: { name: 'autofix/takeover' },
              created_at: '2026-07-06T00:00:00Z',
            },
          ]),
      },
    ).trim();
    expect(labeledTs).toBe('2026-07-06T00:00:00Z');
    expect(reviewScanJob).toContain(
      '"${LAST_LABELED_TS}" > "${LAST_ENGAGE_ACK_TS}"',
    );
    // The dedup must read the CURRENT candidate's comments: pin the per-PR
    // ic.json fetch BEFORE the first ack-timestamp read (reading a previous
    // candidate's file mis-dedups; a missing file kills the scan step under
    // -eo pipefail). Same textual-order technique as the hooks-severed pins.
    const icFetchAt = reviewScanJob.search(normalizedIcFetch);
    const ackReadAt = reviewScanJob.indexOf('LAST_ENGAGE_ACK_TS=');
    expect(icFetchAt).toBeGreaterThan(-1);
    expect(ackReadAt).toBeGreaterThan(icFetchAt);
    // A dry-run scan must neither comment nor advance the real window key.
    expect(reviewScanJob).toContain(
      'DRY-RUN: would post engage ack on #${PR} (window key untouched)',
    );
    // First-pickup grace is keyed by WHO owns the missing ack (the label
    // event's actor): a human in-repo label defers to the DEDICATED ack
    // job (3m of job spin-up), a bot-applied label defers only to the
    // COMMAND's own in-flight write (45s — fork or in-repo alike); past
    // the grace the next scheduled scan heals a failed command ack
    // (≤10 min), and an ic.json snapshot taken between
    // the label write and the command's ack cannot double-post.
    expect(reviewScanJob).toContain('engage ack deferred for #${PR}');
    // Behaviorally pin the LAST_LABELED_BY jq extraction — the load-bearing
    // input to the actor-keyed grace — mirroring the labeledTs treatment
    // above: regex-extract the program, exec it against a multi-event
    // fixture, and assert the returned actor. A presence check alone
    // survives any mutation to the jq body (.actor.login → .user.login,
    // wrong source file, sort_by on the wrong field).
    const labeledByProgram = reviewScanJob
      .match(
        /LAST_LABELED_BY="\$\(jq -rs --arg lb "\$\{TAKEOVER_LABEL\}" '([\s\S]*?)' "\$\{WORKDIR\}\/pr-events\.json"\)"/,
      )?.[1]
      ?.replace(/\n {18}/g, '\n');
    expect(labeledByProgram).toBeTruthy();
    const labeledBy = execFileSync(
      'jq',
      ['-rs', '--arg', 'lb', 'autofix/takeover', labeledByProgram],
      {
        encoding: 'utf8',
        input:
          JSON.stringify([
            {
              event: 'labeled',
              label: { name: 'autofix/takeover' },
              actor: { login: 'wenshao' },
              created_at: '2026-07-02T00:00:00Z',
            },
            {
              event: 'labeled',
              label: { name: 'other' },
              actor: { login: 'mallory' },
              created_at: '2026-07-09T00:00:00Z',
            },
          ]) +
          JSON.stringify([
            {
              event: 'unlabeled',
              label: { name: 'autofix/takeover' },
              actor: { login: 'qwen-code-dev-bot' },
              created_at: '2026-07-08T00:00:00Z',
            },
            {
              event: 'labeled',
              label: { name: 'autofix/takeover' },
              actor: { login: 'qwen-code-dev-bot' },
              created_at: '2026-07-06T00:00:00Z',
            },
          ]),
      },
    ).trim();
    expect(labeledBy).toBe('qwen-code-dev-bot');
    expect(reviewScanJob).toContain('command-applied label <45s ago');
    expect(reviewScanJob).toContain(`date -u -d '45 seconds ago'`);
    // A fork fetch failure (force-push/rename race) discards gracefully
    // instead of a red run, and a fork moved since the scan is discarded at
    // the live re-check rather than fetched/pushed at the stale path.
    expect(workflow).toContain('fork fetch failed for ${HEAD_REPO}');
    expect(workflow).toContain('fork head repository moved or unresolved');
    // The producers must actually REQUEST labels — the jq consumers above
    // stay green on handcrafted fixtures even if a future edit drops the
    // field and skip/takeover filtering silently dies in production.
    expect(
      reviewScanJob.split(
        '--limit 100 --json number,headRefName,isCrossRepository,labels',
      ).length - 1,
    ).toBe(2);
    expect(reviewScanJob).toContain(
      '--json headRefName,headRefOid,statusCheckRollup,createdAt,labels,isCrossRepository,headRepositoryOwner,headRepository,author',
    );
    // Command-style comments are instructions, not feedback — excluded at
    // ALL FIVE feedback sites (scan count via $cf; NEWEST, LIVE_NEW,
    // Critical-only deferral rendering, and the renderer inline) so /triage-,
    // /review-, and /takeover-style
    // invocations never burn an agent cycle on a no-action report.
    expect(reviewScanJob).toContain("COMMAND_FILTER='^\\s*@qwen-code /'");
    expect(reviewScanJob).toContain('test($cf) | not');
    // Ten sites now: the four feedback/deferral exclusions, the
    // over-budget census (command comments are not feedback batches), the
    // conflict handoff wake filter, its scan-side mirror for the
    // stale-base park gate (a /command comment is not a trusted-human
    // response and must not unpark a conflict verdict in either), and the
    // convergence breaker's human-activity boundary in all three of its
    // lockstepped sites — the scan gate, the prepare mirror, and the
    // report step's stale-base guard (#10122) — since a /command comment
    // is not a maintainer weighing in and must not hand the loop a fresh
    // runway.
    expect(workflow.split('test("^\\\\s*@qwen-code /") | not').length - 1).toBe(
      10,
    );
  });

  it('normalizes every paginated WORKDIR fetch to one flat array (>100-item PRs)', () => {
    // gh >= v2.31.0 merges all pages of a REST array endpoint into ONE flat
    // JSON array (cli/cli#7190), so on every hosted runner the WORKDIR files
    // are already single arrays; the jq -s 'add // []' pipes are retained as
    // cheap defense-in-depth. Every fetch that lands in a WORKDIR json file
    // must still pipe through the normalizer: plain-jq consumers
    // (MARKERS/REARM_KEY/ROUND, CAP_NOTICED, BASE_UPDATE_RECENT,
    // LAST_REJECTION, PRIOR_TIMEOUTS, the milestone census) would
    // mis-aggregate on a multi-doc file — ROUND becomes a multi-line string
    // and the cap arithmetic dies silently — while NEWEST/LIVE_NEW
    // additionally bind rv/rc/ic/checks POSITIONALLY, so one multi-page file
    // shifts every later slot. Slurp-style readers (jq -rs add, --slurpfile
    // + add) are unaffected: add is idempotent over a single flat array.
    // The two-page fixtures below are synthetic (the per-page shape gh <
    // v2.31.0 emitted): they exercise the jq mechanics of the normalizer and
    // its consumers, not the wire format current gh produces.
    expect(workflowWithScripts).not.toContain('--paginate > "');
    // Pin the total --paginate code-site count so ANY new paginated site
    // forces a deliberate test update, however it is spaced or line-wrapped:
    // Review job listings are slurped directly by jq -es and never persisted.
    expect(workflowWithScripts.split('--paginate').length - 1).toBe(26);
    // scan ic + pr-events + ic re-fetch + scan rv/rc + prepare rv/rc/ic +
    // report COMMENTS_JSON fallback + the cap-branch release-evidence events
    // fetch (R4-1) + the scan park gate's rv/rc fetches (the wake mirror
    // needs the same human-feedback legs prepare reads) + the report step's
    // convergence-guard rv/rc/ic re-fetches (#10122: the guard re-derives
    // the breaker's reading over FRESH fetches, so it owns three new
    // normalized sites) = fifteen normalized fetch sites. The
    // blocked-takeover status lookup is deliberately NOT among them: like the
    // sibling STATUS_ID read, it consumes the page stream inline via
    // `--jq ... | .id` into `tail -1` and never lands in a WORKDIR json file,
    // so piping it through `jq -s 'add // []'` would wrap the id stream in an
    // array and break the tail-1 consumer. The #8888 deferred-review ack
    // dedup is the same class: `--jq '.[].body'` feeds a grep, never a
    // WORKDIR file, so it bumps the total pin but not the normalizer count.
    // The R11-2 engaged-stale guard's comments/events reads in
    // takeover-ack are the same class too: captured into shell variables
    // and consumed by slurp-style `jq -rs 'add // [] | …'` (idempotent
    // over a single flat array), never a WORKDIR file. The review-thread
    // fetch in resolve_and_reply_threads is the same class again — a GraphQL
    // paginate whose `--jq '…nodes[]'` stream is slurped straight into
    // THREADS_JSON — so it bumps the total pin above without joining the
    // normalizer count below. The heartbeat's deep-link job lookup (af-150)
    // is the same class once more: the run-attempt jobs listing is slurped
    // by `jq -rs` into a shell variable to resolve ONE job id, never a
    // WORKDIR file, so it bumps the total pin without joining the count
    // below.
    expect(workflow.split("jq -s 'add // []'").length - 1).toBe(15);
    // Empty-input semantics: a total gh failure feeds the fallback an EMPTY
    // stream, where the normalizer filter must yield '[]' and not 'null' —
    // the PRIOR_HEADS consumer below iterates the result with .[], which
    // dies on null ("Cannot iterate over null"). Every existing behavioral
    // fixture is non-empty, where 'add // []' and bare 'add' are
    // indistinguishable, so run the fallback's ACTUAL filter against empty
    // stdin and pin the empty case explicitly.
    const fallbackFilter = reviewAddressReportStep.match(
      /COMMENTS_JSON="\$\(gh api "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/comments" --paginate 2> \/dev\/null \| jq -s '([\s\S]*?)' \|\| true\)"/,
    )?.[1];
    expect(fallbackFilter).toBeTruthy();
    expect(
      execFileSync('jq', ['-s', fallbackFilter], {
        encoding: 'utf8',
        input: '',
      }).trim(),
    ).toBe('[]');
    expect(
      execFileSync('jq', ['-s', 'add'], {
        encoding: 'utf8',
        input: '',
      }).trim(),
    ).toBe('null'); // what dropping '// []' would silently produce
    const priorHeadsProgram = reviewAddressReportStep
      .match(
        /PRIOR_HEADS="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" --arg win "\$\{WINDOW:-none\}" '([\s\S]*?)' <<< "\$\{COMMENTS_JSON\}"/,
      )?.[1]
      ?.replace(/\n {16}/g, '\n');
    expect(priorHeadsProgram).toBeTruthy();
    expect(() =>
      execFileSync(
        'jq',
        ['-r', '--arg', 'ab', 'bot', '--arg', 'win', 'none', priorHeadsProgram],
        { encoding: 'utf8', input: 'null' },
      ),
    ).toThrow(); // Cannot iterate over null
    expect(
      execFileSync(
        'jq',
        ['-r', '--arg', 'ab', 'bot', '--arg', 'win', 'none', priorHeadsProgram],
        { encoding: 'utf8', input: '[]' },
      ),
    ).toBe(''); // cleanly empty — duplicate-report suppression stays intact

    // Behavioral, against real jq: markers split across two pages. The raw
    // page stream BREAKS the plain consumer (two outputs — the negative
    // control), the normalized stream aggregates across the page boundary.
    const markersProgram = reviewScanJob.match(
      /MARKERS="\$\(jq -c --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' "\$\{WORKDIR\}\/ic\.json"\)"/,
    )?.[1];
    expect(markersProgram).toBeTruthy();
    const roundProgram = reviewScanJob.match(
      /ROUND="\$\(jq -r --arg key "\$\{REARM_KEY\}" --argjson start "\$\{ROUND_START\}" '([\s\S]*?)' <<< "\$\{MARKERS\}"\)"/,
    )?.[1];
    expect(roundProgram).toBeTruthy();
    const pageOne = JSON.stringify([
      {
        user: { login: 'bot' },
        body: 'r3 <!-- autofix-eval ts=2026-07-01T00:00:00Z acted=true round=3 -->',
        created_at: '2026-07-01T00:00:00Z',
      },
    ]);
    const pageTwo = JSON.stringify([
      {
        user: { login: 'bot' },
        body: 'r7 <!-- autofix-eval ts=2026-07-06T00:00:00Z acted=true round=7 -->',
        created_at: '2026-07-06T00:00:00Z',
      },
    ]);
    const rawMarkers = execFileSync(
      'jq',
      ['-c', '--arg', 'ab', 'bot', markersProgram],
      { encoding: 'utf8', input: pageOne + pageTwo },
    ).trim();
    expect(rawMarkers.split('\n')).toHaveLength(2); // the pre-fix corruption
    const flat = execFileSync('jq', ['-cs', 'add // []'], {
      encoding: 'utf8',
      input: pageOne + pageTwo,
    });
    const markers = execFileSync(
      'jq',
      ['-c', '--arg', 'ab', 'bot', markersProgram],
      { encoding: 'utf8', input: flat },
    ).trim();
    expect(markers.split('\n')).toHaveLength(1);
    const round = execFileSync(
      'jq',
      ['-r', '--arg', 'key', 'none', '--argjson', 'start', '0', roundProgram],
      { encoding: 'utf8', input: markers },
    ).trim();
    expect(round).toBe('7'); // max round crosses the page boundary

    // Positional binding: NEWEST reads rv/rc/ic/checks as .[0]..[3]. With a
    // normalized rv.json the page-2 review is found; feeding the RAW
    // two-page rv.json instead shifts rc/ic into the wrong slots and the
    // page-2 review timestamp is silently lost (negative control).
    const newestProgram = workflow.match(
      /NEWEST="\$\(jq -rs \\\n[\s\S]*?--argjson trust "\$\{TRUSTED_ASSOC\}" '([\s\S]*?)' "\$\{WORKDIR\}\/rv\.json"/,
    )?.[1];
    expect(newestProgram).toBeTruthy();
    const rvPages =
      JSON.stringify([
        {
          submitted_at: '2026-07-01T00:00:00Z',
          user: { login: 'maint' },
          author_association: 'MEMBER',
          state: 'COMMENTED',
        },
      ]) +
      JSON.stringify([
        {
          submitted_at: '2026-07-09T00:00:00Z',
          user: { login: 'maint' },
          author_association: 'MEMBER',
          state: 'CHANGES_REQUESTED',
        },
      ]);
    const dir = mkdtempSync(join(tmpdir(), 'autofix-paginate-'));
    try {
      const newestArgs = (rv) => [
        '-rs',
        '--arg',
        'wm',
        '',
        '--arg',
        'rb',
        'qwen-code-review-bot',
        '--arg',
        'ab',
        'bot',
        '--argjson',
        'trust',
        '["OWNER", "MEMBER", "COLLABORATOR"]',
        newestProgram,
        rv,
        join(dir, 'rc.json'),
        join(dir, 'ic.json'),
        join(dir, 'checks.json'),
      ];
      writeFileSync(
        join(dir, 'rv.json'),
        execFileSync('jq', ['-cs', 'add // []'], {
          encoding: 'utf8',
          input: rvPages,
        }),
      );
      writeFileSync(join(dir, 'rv-raw.json'), rvPages);
      writeFileSync(join(dir, 'rc.json'), '[]');
      writeFileSync(join(dir, 'ic.json'), '[]');
      writeFileSync(join(dir, 'checks.json'), '[]');
      const newest = execFileSync('jq', newestArgs(join(dir, 'rv.json')), {
        encoding: 'utf8',
      }).trim();
      expect(newest).toBe('2026-07-09T00:00:00Z');
      const shifted = execFileSync('jq', newestArgs(join(dir, 'rv-raw.json')), {
        encoding: 'utf8',
      }).trim();
      expect(shifted).toBe('2026-07-01T00:00:00Z'); // page 2 lost pre-fix
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('raises the round cap to TAKEOVER_MAX_ROUNDS while the label is present', () => {
    // Large managed PRs routinely need dozens of feedback rounds — that is
    // the point of takeover — so the unattended MAX_ROUNDS would strangle
    // it. The circuit breaker stays, sized for delegated work; removing the
    // label restores the strict cap on the next scan.
    expect(workflow).toContain("TAKEOVER_MAX_ROUNDS: '100'");
    // Pausing at the cap is VISIBLE on a managed PR — once per counting
    // window (deduped by marker newer than the latest re-arm), with re-arm
    // guidance in the body.
    expect(reviewScanJob).toContain('<!-- takeover-cap-reached -->');
    expect(reviewScanJob).toContain('Takeover paused');
    // The cap notice covers ALL managed PRs, not just takeover: standard
    // bot PRs used to cap in silence (#7836 hit 10/10 with zero PR-visible
    // notice), which let the shepherd's conflict dispatch die silently on
    // a cap the PR page never mentioned. Same marker → same
    // once-per-window dedup for both variants.
    expect(reviewScanJob).toContain('AutoFix paused');
    // Three sites: the dedup census read + BOTH notice bodies — the shared
    // marker is what gives the two variants one once-per-window dedup.
    expect(
      reviewScanJob.split('<!-- takeover-cap-reached -->').length - 1,
    ).toBe(3);
    // A FORCED dispatch (shepherd conflict lever or a human) refused at the
    // cap gate answers on the PR — observed on #7836: '🐑 dispatched the
    // autofix loop' followed by a green run that did nothing, with the
    // refusal visible only in the Actions log. Gated on workflow_dispatch:
    // FORCED_PR is ALSO set for trusted pull_request_review submissions
    // (route emits pr_number for those), and answering each one loudly
    // spammed 7 refusals on #7836 — those stay covered by the
    // once-per-window pause notice. No dedup on the dispatch itself: the
    // shepherd sends at most one per head, and a human asking twice
    // deserves two answers. fork-bridge dispatches are the one
    // dispatch-shaped exception — they are fork-PR reviews laundered into
    // dispatch form, so answering each one loudly would post one refusal
    // per review on a capped fork PR (the exact #7836 spam this gate
    // prevents). But `source` is a public workflow_dispatch input a manual
    // dispatch can set, so the silence is honored ONLY on positive proof of
    // origin: a recent SUCCESSFUL fork-bridge run whose title names this
    // exact PR. Unverified markers are answered like explicit dispatches.
    expect(reviewScanJob).toContain(
      "DISPATCH_SOURCE: \"${{ github.event_name == 'workflow_dispatch' && inputs.source || '' }}\"",
    );
    expect(reviewScanJob).toContain('FORK_BRIDGE_VERIFIED=false');
    expect(reviewScanJob).toContain(
      '--workflow qwen-autofix-fork-bridge.yml --limit 20 --json conclusion,createdAt,displayTitle',
    );
    expect(reviewScanJob).toContain(
      'startswith("fork-bridge: fork-signal: PR \\($pr) reviewed by ")',
    );
    expect(reviewScanJob).toContain('fork-bridge provenance unverified');
    expect(reviewScanJob).toContain(
      'if [[ -n "${FORCED_PR}" && "${FORCED_PR}" == "${PR}" && "${EVENT_NAME}" == \'workflow_dispatch\' && "${FORK_BRIDGE_VERIFIED}" != \'true\' ]]; then',
    );
    expect(reviewScanJob).toContain('<!-- takeover-cap-refused -->');
    expect(reviewScanJob).toContain('Dispatch refused');
    expect(reviewScanJob).toContain('DRY-RUN: would post cap-refused notice');
    expect(reviewScanJob).toContain(
      'cap-refused notice skipped: PAT authenticates as',
    );
    // Provenance is a GitHub-records check: success conclusion, a title
    // naming the exact PR (no prefix collisions), and a recent createdAt.
    // Replay the extracted jq program VERBATIM so a dropped predicate fails
    // the test, not just a substring.
    const provenanceJq = reviewScanJob.match(
      /jq -e --arg pr "\$\{PR\}" --arg cutoff "\$\{BRIDGE_CUTOFF\}" '([\s\S]*?)' <<< "\$\{BRIDGE_RUNS\}"/,
    )?.[1];
    expect(provenanceJq).toBeTruthy();
    const verifies = (runs, pr = '7836', cutoff = '2026-08-07T04:00:00Z') =>
      spawnSync(
        'jq',
        ['-e', '--arg', 'pr', pr, '--arg', 'cutoff', cutoff, provenanceJq],
        {
          input: JSON.stringify(runs),
          encoding: 'utf8',
        },
      ).status === 0;
    const bridgeRun = (displayTitle, over = {}) => ({
      conclusion: 'success',
      createdAt: '2026-08-07T10:00:00Z',
      displayTitle,
      ...over,
    });
    const MATCHING = 'fork-bridge: fork-signal: PR 7836 reviewed by wenshao';
    expect(verifies([bridgeRun(MATCHING)])).toBe(true);
    // A different PR's bridge run proves nothing.
    expect(
      verifies([
        bridgeRun('fork-bridge: fork-signal: PR 999 reviewed by wenshao'),
      ]),
    ).toBe(false);
    // No prefix collision: PR 78366 is not PR 7836.
    expect(
      verifies([
        bridgeRun('fork-bridge: fork-signal: PR 78366 reviewed by wenshao'),
      ]),
    ).toBe(false);
    // Only SUCCESSFUL bridge runs count, and only recent ones.
    expect(verifies([bridgeRun(MATCHING, { conclusion: 'failure' })])).toBe(
      false,
    );
    expect(
      verifies([bridgeRun(MATCHING, { createdAt: '2026-08-07T03:00:00Z' })]),
    ).toBe(false);
    expect(verifies([])).toBe(false);
    // The loud refusal is gated on workflow_dispatch (FORCED_PR is also set
    // for trusted review submissions) and EXCLUDES only PROVENANCE-VERIFIED
    // fork-bridge dispatches. Replay the guard VERBATIM so a dropped
    // condition fails the test, not just a substring: an explicit dispatch
    // is answered, a verified fork-bridge dispatch stays silent, and a
    // fork-bridge MARKER without verification is answered like an explicit
    // dispatch (the replay cannot call the API — verification state rides
    // FORK_BRIDGE_VERIFIED, set by the jq program replayed above).
    const refusedGuard = reviewScanJob.match(
      /(if \[\[ -n "\$\{FORCED_PR\}" && "\$\{FORCED_PR\}" == "\$\{PR\}" && "\$\{EVENT_NAME\}" == 'workflow_dispatch' && "\$\{FORK_BRIDGE_VERIFIED\}" != 'true' \]\]; then)/,
    )?.[1];
    expect(refusedGuard).toBeTruthy();
    const refuses = (eventName, forkBridgeVerified = 'false') =>
      execFileSync('bash', ['-c', `${refusedGuard}\necho REFUSED\nfi`], {
        env: {
          ...process.env,
          FORCED_PR: '7836',
          PR: '7836',
          EVENT_NAME: eventName,
          FORK_BRIDGE_VERIFIED: forkBridgeVerified,
        },
        encoding: 'utf8',
      }).trim();
    expect(refuses('workflow_dispatch')).toContain('REFUSED');
    expect(refuses('workflow_dispatch', 'true')).not.toContain('REFUSED');
    expect(refuses('pull_request_review')).not.toContain('REFUSED');
    // The standard-mode pause and the refusal both point at the actual
    // recovery command as a printf ARG (the takeover variant keeps its
    // takeover-command-only wording).
    const capBodies =
      reviewScanJob.match(/printf '[^']*takeover-cap-re[^']*'[^\n]*/g) ?? [];
    expect(capBodies).toHaveLength(3);
    expect(
      capBodies.filter((b) => b.includes('"${RETRY_COMMAND}"')),
    ).toHaveLength(2);
    expect(reviewScanJob).toMatch(
      /CAP_NOTICED=[\s\S]*?contains\("<!-- takeover-cap-reached -->"\)[\s\S]*?> \$rt/,
    );
    expect(reviewScanJob).toContain('"${CAP_NOTICED}" == "0"');
    // The notice honors dry-run and re-verifies live consent right before
    // posting (a takeover label pulled moments ago gets no stale notice).
    expect(reviewScanJob).toContain('DRY-RUN: would post cap-paused notice');
    expect(reviewScanJob).toContain(
      'cap notice skipped: consent changed since the snapshot',
    );
    // The queued toggle re-verifies state and base, and author privilege is
    // LIVE (triage+ today), never durable authorship alone. A closed PR
    // drops silently; a non-main base refuses out loud (engage side only).
    expect(workflow).toContain('no longer an open PR');
    expect(workflow).toContain(
      `takeover command refused: PR #\${PR} targets '\${CMD_BASE_REF}' not 'main'`,
    );
    expect(routeStep).toContain('admin|maintain|write|triage)');
    expect(reviewScanJob).toContain('"${ROUND}" -ge "${EFF_MAX_ROUNDS}"');
    // The effective cap travels in the matrix target and SHADOWS the
    // workflow-level MAX_ROUNDS inside the address job, so every round
    // message, marker, and cap gate uses it consistently.
    expect(reviewScanJob).toContain('max_rounds: $mr');
    expect(workflow).toContain("MAX_ROUNDS: '${{ matrix.target.max_rounds }}'");
    // Replay the cap selection VERBATIM: takeover-labeled →
    // TAKEOVER_MAX_ROUNDS (100), plain → the strict default (5).
    const capSelect = reviewScanJob.match(
      /(HAS_TAKEOVER="\$\(jq[\s\S]*?EFF_MAX_ROUNDS="\$\{TAKEOVER_MAX_ROUNDS\}")/,
    )?.[1];
    expect(capSelect).toBeTruthy();
    const cap = (labels) =>
      execFileSync(
        'bash',
        [
          '-c',
          `PR_META='${JSON.stringify({ labels: labels.map((name) => ({ name })) })}'\n${capSelect.replace(/\n {12}/g, '\n')}\nprintf '%s' "$EFF_MAX_ROUNDS"`,
        ],
        {
          env: {
            ...process.env,
            MAX_ROUNDS: '5',
            TAKEOVER_MAX_ROUNDS: '100',
            TAKEOVER_LABEL: 'autofix/takeover',
          },
          encoding: 'utf8',
        },
      )
        .split('\n')
        .at(-1);
    expect(cap(['autofix/takeover'])).toBe('100');
    expect(cap(['autofix/takeover', 'unrelated'])).toBe('100');
    expect(cap([])).toBe('5');
    expect(cap(['unrelated'])).toBe('5');
    // The cap-pause dedup is bounded by the CURRENT window key (a variable
    // rename here once left a dangling reference — empty rt — silently
    // turning per-window dedup into per-lifetime). Replay the extracted jq.
    expect(reviewScanJob).toContain('NOTICE_RT="${REARM_KEY}"');
    const dedup = reviewScanJob
      .match(
        /CAP_NOTICED="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" --arg rt "\$\{NOTICE_RT\}" '([\s\S]*?)' "\$\{WORKDIR\}\/ic\.json"\)"/,
      )?.[1]
      ?.replace(/\n {18}/g, '\n');
    expect(dedup).toBeTruthy();
    const noticed = (noticeAt, rt) =>
      execFileSync(
        'jq',
        ['-r', '--arg', 'ab', 'qwen-code-dev-bot', '--arg', 'rt', rt, dedup],
        {
          encoding: 'utf8',
          input: JSON.stringify([
            {
              user: { login: 'qwen-code-dev-bot' },
              created_at: noticeAt,
              body: '⏸️ … <!-- takeover-cap-reached -->',
            },
          ]),
        },
      ).trim();
    // Old window's notice, fresh key → posts again (0 = not yet noticed).
    expect(noticed('2026-07-18T09:00:00Z', '2026-07-18T10:00:00Z')).toBe('0');
    // Notice inside the current window → suppressed.
    expect(noticed('2026-07-18T11:00:00Z', '2026-07-18T10:00:00Z')).toBe('1');
    // No key yet (lifetime dedup, rt='') → any prior notice suppresses.
    expect(noticed('2026-07-18T09:00:00Z', '')).toBe('1');
    // The consent gate is the core behavioral change: standard bot PRs now
    // receive cap notices (they used to be takeover-only). Replay the gate
    // VERBATIM under all four label/takeover permutations so a dropped
    // HAS_TAKEOVER guard or a reverted skip-wins condition fails the test,
    // not just a substring assertion.
    const consentGate = reviewScanJob.match(
      /(if \[\[ " \$\{LIVE_LABELS\} " == \*" \$\{SKIP_LABEL\} "\* \]\] \\\n[\s\S]*?continue\n {16}fi)/,
    )?.[1];
    expect(consentGate).toBeTruthy();
    const gate = (liveLabels, hasTakeover) =>
      execFileSync(
        'bash',
        [
          '-c',
          `for _ in 1; do\n${consentGate.replace(/\n {16}/g, '\n')}\necho PROCEED\ndone`,
        ],
        {
          env: {
            ...process.env,
            LIVE_LABELS: liveLabels,
            HAS_TAKEOVER: hasTakeover,
            SKIP_LABEL: 'autofix/skip',
            TAKEOVER_LABEL: 'autofix/takeover',
          },
          encoding: 'utf8',
        },
      ).trim();
    // Standard bot PR, no skip label → NOT skipped (the #7836 case).
    expect(gate('autofix/managed', 'false')).toContain('PROCEED');
    // Standard bot PR + skip label → skipped everywhere.
    expect(gate('autofix/managed autofix/skip', 'false')).toContain(
      'cap notice skipped',
    );
    // Takeover PR with its label removed → skipped (stale consent).
    expect(gate('autofix/managed', 'true')).toContain('cap notice skipped');
    // Takeover PR with the label still present → NOT skipped.
    expect(gate('autofix/managed autofix/takeover', 'true')).toContain(
      'PROCEED',
    );
    // B12: the consent re-read FAILS CLOSED for standard bot PRs too — an
    // unreadable `gh pr view` must skip the write entirely (a collapse to
    // '' would ignore a concurrently added skip). The block sits BEFORE the
    // consent gate.
    expect(reviewScanJob).toContain(
      'cap notice skipped: label state unreadable (fail closed)',
    );
    const unreadableIdx = reviewScanJob.indexOf(
      'if [[ -z "${LIVE_LABELS_JSON}" ]]; then',
    );
    expect(unreadableIdx).toBeGreaterThan(-1);
    expect(unreadableIdx).toBeLessThan(
      reviewScanJob.indexOf('if [[ " ${LIVE_LABELS} " == *" ${SKIP_LABEL} "*'),
    );
    // R8-17: the fail-closed gate actually SKIPS the writes — the
    // `continue` is load-bearing (without it an unreadable state falls
    // through the consent gate, whose empty-string disjuncts are both
    // false, and POSTs over a concurrently added skip).
    expect(reviewScanJob).toMatch(
      /if \[\[ -z "\$\{LIVE_LABELS_JSON\}" \]\]; then\n\s+echo "🧭 cap notice skipped: label state unreadable \(fail closed\) on #\$\{PR\}"\n\s+continue/,
    );
    // Candidates drain newest-first, and the free busy skip never consumes
    // inspection budget.
    expect(reviewScanJob).toContain('sort_by(-.number)');
    // …with a ROTATING start offset: a fixed order plus the budget would
    // starve the oldest tail forever once the pool exceeds the budget.
    expect(reviewScanJob).toContain('ROT_OFF=');
    expect(reviewScanJob).toContain('.[$o:] + .[:$o]');
    // The free skips (busy, idle-backoff) both live in the loop head,
    // BEFORE the budget increment — assert on the slice, not a byte
    // distance (comment growth must not red-light CI, and arbitrary code
    // between the skips and the increment must).
    const loopHead = reviewScanJob.slice(
      reviewScanJob.indexOf('for PR in ${CANDIDATES}'),
      reviewScanJob.indexOf('INSPECTED=$(( INSPECTED + 1 ))'),
    );
    expect(loopHead).toContain("'busy'");
    expect(loopHead).toContain("'idle-backoff'");
    expect(loopHead).not.toContain('INSPECTED=');
  });

  it('counts one attempt per run, parks a breaker stop, and keeps a spent bot budget', () => {
    // Three shapes the budget boundary got wrong: (1) the census key, (2) a
    // breaker stop that spends the budget on its way out, (3) the label an
    // automatic release takes away from a spent bot engagement.
    const budgetBlock = reviewScanJob.match(
      /(BUDGET_FLOOR="\$\(jq[\s\S]*?\n {12}fi)/,
    )?.[1];
    expect(budgetBlock).toBeTruthy();
    const haltBlock = reviewScanJob.match(
      /(BUDGET_SENTINELS="\$\(jq[\s\S]*?BUDGET_CONV}" != '0' \]\] && BUDGET_HALTED=true)/,
    )?.[1];
    expect(haltBlock).toBeTruthy();
    const read = ({
      markers,
      budget,
      round = '0',
      start = '0',
      bot = 'false',
      label = 'true',
      notices = [],
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-budget-identity-'));
      try {
        writeFileSync(
          join(dir, 'ic.json'),
          JSON.stringify([
            {
              user: { login: 'qwen-code-dev-bot' },
              created_at: '2026-07-18T00:00:00Z',
              body: `<!-- takeover-ack engaged -->\n<!-- autofix-round-budget ${budget} -->`,
            },
            ...notices,
          ]),
        );
        const out = execFileSync(
          'bash',
          [
            '-c',
            [
              "AUTOFIX_BOT='qwen-code-dev-bot'",
              `WORKDIR='${dir}'`,
              "REARM_KEY='2026-07-18T00:00:00Z'",
              `ROUND_BUDGET='${budget}'`,
              "BUDGET_FLOOR=''",
              "TIMEOUT_WINDOW_CAP='3'",
              `PR_META='${JSON.stringify({ author: { login: bot === 'true' ? 'qwen-code-dev-bot' : 'maint-a' } })}'`,
              `HAS_TAKEOVER='${label}'`,
              `MARKERS='${JSON.stringify(markers)}'`,
              "EFF_MAX_ROUNDS='100'",
              budgetBlock.replace(/\n {12}/g, '\n'),
              `ROUND='${round}'`,
              `ROUND_START='${start}'`,
              haltBlock.replace(/\n {12}/g, '\n'),
              'printf \'%s|%s|%s|%s\' "$ROUND_BUDGET" "$EFF_MAX_ROUNDS" "$BUDGET_SPENT" "$BUDGET_HALTED"',
            ].join('\n'),
          ],
          { encoding: 'utf8' },
        ).trim();
        const [kept, eff, spent, halted] = out.split('|');
        return { kept, eff, spent, halted };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const mk = (round, run, ts = '2026-07-18T10:00:00Z') => ({
      ts,
      round,
      win: '2026-07-18T00:00:00Z',
      run,
      at: '',
    });
    const SENTINEL = '9999-12-31T23:59:59Z';
    const notice = (body) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: '2026-07-18T11:00:00Z',
      body,
    });

    // (1) Two executions that report the same watermark and round are two
    // attempts; without a per-attempt identity they collapsed into one and a
    // conflicted for-2 PR re-ran every tick forever.
    expect(
      read({
        markers: [mk(2, 'run-a'), mk(2, 'run-b')],
        budget: '2',
        round: '2',
      }),
    ).toEqual({ kept: '2', eff: '2', spent: 'true', halted: 'false' });
    // A legacy marker pair with no run= still dedupes, so a re-run cannot
    // double-charge a budget written before the identity existed.
    expect(
      read({ markers: [mk(2, ''), mk(2, '')], budget: '2', round: '2' }).spent,
    ).toBe('false');
    // Two distinct runs are also two attempts for the prepare-side census.
    expect(
      read({
        markers: [mk(1, 'run-a'), mk(1, 'run-b')],
        budget: '2',
        round: '1',
      }).spent,
    ).toBe('true');

    // (2) A breaker stop is not a spent budget. The consecutive-failure breaker
    // jumps the round to MAX_ROUNDS with a real timestamp, so the trailing
    // sentinel streak stays 0 — the round/attempt comparison is what catches it.
    expect(
      read({
        markers: [mk(5, 'a'), mk(6, 'b'), mk(7, 'c'), mk(8, 'd'), mk(10, 'e')],
        budget: '5',
        round: '10',
      }).halted,
    ).toBe('true');
    // The cumulative timeout breaker spends the budget with no trailing streak.
    expect(
      read({
        markers: [
          mk(1, 'a', SENTINEL),
          mk(1, 'b'),
          mk(2, 'c', SENTINEL),
          mk(2, 'd'),
          mk(3, 'e', SENTINEL),
        ],
        budget: '5',
        round: '3',
      }).halted,
    ).toBe('true');
    // The convergence breaker pushes with real timestamps; its notice is the
    // only artifact, and its continue preempts the park, so the gate reads it.
    expect(
      read({
        markers: [mk(1, 'a'), mk(2, 'b'), mk(3, 'c')],
        budget: '3',
        round: '3',
        notices: [notice('<!-- autofix-convergence-break -->')],
      }).halted,
    ).toBe('true');
    // A genuinely spent budget is not halted.
    expect(
      read({
        markers: [mk(1, 'a'), mk(2, 'b')],
        budget: '2',
        round: '2',
      }).halted,
    ).toBe('false');
    // ONE sentinel is not a halt: the threshold is TIMEOUT_WINDOW_CAP, so a
    // single crashed attempt spends its turn and the window goes on. Lowering
    // the bound to `-ge 1` reds this.
    expect(
      read({
        markers: [mk(1, 'a', SENTINEL), mk(2, 'b')],
        budget: '3',
        round: '2',
      }).halted,
    ).toBe('false');
    // …and a convergence notice OLDER than the window key is not a halt
    // either: only a notice inside the current window counts.
    expect(
      read({
        markers: [mk(1, 'a')],
        budget: '2',
        round: '1',
        notices: [
          {
            user: { login: 'qwen-code-dev-bot' },
            created_at: '2026-07-17T23:00:00Z',
            body: '<!-- autofix-convergence-break -->',
          },
        ],
      }).halted,
    ).toBe('false');

    // (3) The shepherds 3-day auto-release takes the label away from a paused
    // bot PR. A spent budget must survive that, or EFF falls back to 10 and the
    // PR is re-selected for rounds N+1..10.
    expect(
      read({
        markers: [mk(1, 'a'), mk(2, 'b'), mk(3, 'c')],
        budget: '3',
        round: '3',
        bot: 'true',
        label: 'false',
      }),
    ).toEqual({ kept: '3', eff: '3', spent: 'true', halted: 'false' });
    // An UNSPENT budget still dies with the label…
    expect(
      read({
        markers: [mk(1, 'a')],
        budget: '3',
        round: '1',
        bot: 'true',
        label: 'false',
      }).kept,
    ).toBe('0');
    // …and a human release keeps no cap at all (af-160: removing the label
    // restores the strict cap).
    expect(
      read({
        markers: [mk(1, 'a'), mk(2, 'b'), mk(3, 'c')],
        budget: '3',
        round: '3',
        bot: 'false',
        label: 'false',
      }).kept,
    ).toBe('0');
  });

  it('bounds a for-N window and releases the PR when the budget is spent', () => {
    // The budget is a CAP, not a counter: the scan reads its own marker off
    // the window anchor and lowers EFF_MAX_ROUNDS, so every existing cap gate
    // applies unchanged. Replay the read VERBATIM (drift fails) — window
    // scoping is the property that keeps a spent budget from leaking into the
    // next window, so it is worth a behavioral test rather than a substring.
    const budgetRead = reviewScanJob.match(
      /(BUDGET_FLOOR="\$\(jq[\s\S]*?\n {12}fi)/,
    )?.[1];
    expect(budgetRead).toBeTruthy();
    const budget = (comments, key, hasLabel = 'true', cap = '100') => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-budget-read-'));
      try {
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(comments));
        return execFileSync(
          'bash',
          [
            '-c',
            `AUTOFIX_BOT='qwen-code-dev-bot'\nREARM_KEY='${key}'\nWORKDIR='${dir}'\nHAS_TAKEOVER='${hasLabel}'\nEFF_MAX_ROUNDS='${cap}'\n${budgetRead.replace(/\n {12}/g, '\n')}\nprintf '%s' "$EFF_MAX_ROUNDS"`,
          ],
          { encoding: 'utf8' },
        ).trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const anchor = (at, body) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: at,
      body,
    });
    // The anchor's marker caps the window…
    expect(
      budget(
        [
          anchor(
            '2026-07-18T10:00:00Z',
            '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 2 -->',
          ),
        ],
        '2026-07-18T10:00:00Z',
      ),
    ).toBe('2');
    // …an anchored window without one keeps the takeover cap…
    expect(
      budget(
        [anchor('2026-07-18T10:00:00Z', '<!-- takeover-ack engaged -->')],
        '2026-07-18T10:00:00Z',
      ),
    ).toBe('100');
    // …and a PREVIOUS window's budget never applies to the current one.
    expect(
      budget(
        [
          anchor(
            '2026-07-18T09:00:00Z',
            '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 2 -->',
          ),
          anchor('2026-07-18T10:00:00Z', '<!-- takeover-ack engaged -->'),
        ],
        '2026-07-18T10:00:00Z',
      ),
    ).toBe('100');
    // Only a bot-authored, bounded, single/double-digit marker counts: a
    // maintainer cannot hand-edit a cap onto the anchor.
    expect(
      budget(
        [
          {
            user: { login: 'human-a' },
            created_at: '2026-07-18T10:00:00Z',
            body: '<!-- autofix-round-budget 1 -->',
          },
        ],
        '2026-07-18T10:00:00Z',
      ),
    ).toBe('100');
    expect(
      budget(
        [anchor('2026-07-18T10:00:00Z', '<!-- autofix-round-budget 100 -->')],
        '2026-07-18T10:00:00Z',
      ),
    ).toBe('100');
    // The budget dies with the label: `stop` posts a `takeover-ack released`
    // ack that never moves the window anchor, so without this gate a
    // bot-authored PR would sit at N/N and re-apply needs-human forever.
    expect(
      budget(
        [anchor('2026-07-18T10:00:00Z', '<!-- autofix-round-budget 2 -->')],
        '2026-07-18T10:00:00Z',
        'false',
      ),
    ).toBe('100');
    // The budget only ever LOWERS the cap. Replay an incoming cap below the
    // marker — the state the takeover label would restore after a release, and
    // the shape a future cap change could reach — so the `-lt` half of the
    // clamp is exercised: without it a stale marker would RAISE a strict 10 to
    // 20, the inverse of the documented invariant.
    expect(
      budget(
        [anchor('2026-07-18T10:00:00Z', '<!-- autofix-round-budget 20 -->')],
        '2026-07-18T10:00:00Z',
        'true',
        '10',
      ),
    ).toBe('10');

    // The boundary behavior: a spent budget RELEASES a human-authored PR
    // (note + label DELETE, no escalation) and never promotes the PR to
    // autofix/needs-human. Replay with a PATH-stubbed gh.
    const release = reviewScanJob.match(
      /(if \[\[ "\$\{BUDGET_SPENT\}" == 'true'[\s\S]*?\n {14}fi)/,
    )?.[1];
    expect(release).toBeTruthy();
    const runRelease = ({
      labelsJson = '{"labels":[{"name":"autofix/takeover"}]}',
      notices = [],
      dryRun = 'false',
      actor = 'qwen-code-dev-bot',
      writeFails = false,
    } = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-budget-release-'));
      try {
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(notices));
        writeFileSync(join(dir, 'labels.json'), labelsJson);
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            'if [[ "$1" == "pr" && "$2" == "view" ]]; then cat ' +
              join(dir, 'labels.json') +
              '; exit 0; fi',
            'if [[ "$1" == "api" && "$2" == "user" ]]; then printf "%s" "$STUB_ACTOR"; exit 0; fi',
            'echo "WRITE $*" >> ' + join(dir, 'writes.log'),
            'if [[ -n "${STUB_WRITE_FAIL:-}" && "$*" == *"labels/"* ]]; then echo "HTTP 502" >&2; exit 1; fi',
            'exit 0',
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        writeFileSync(join(dir, 'writes.log'), '');
        writeFileSync(join(dir, 'fleet.log'), '');
        const stdout = execFileSync(
          'bash',
          [
            '-c',
            `fleet_row() { printf '%s|%s\\n' "$2" "$3" >> ${join(dir, 'fleet.log')}; }\nfor _ in 1; do\n${release.replace(/\n {14}/g, '\n')}\necho FELLTHROUGH\ndone`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              WORKDIR: dir,
              PR: '7165',
              REPO: 'QwenLM/qwen-code',
              TAKEOVER_LABEL: 'autofix/takeover',
              SKIP_LABEL: 'autofix/skip',
              NEEDS_HUMAN_LABEL: 'autofix/needs-human',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              REARM_KEY: '2026-07-18T10:00:00Z',
              ROUND_BUDGET: '2',
              ROUND: '2',
              BUDGET_USED: '2',
              BUDGET_STREAK: '0',
              FORCED_PR: '',
              TIMEOUT_WINDOW_CAP: '3',
              BUDGET_SPENT: 'true',
              BUDGET_HALTED: 'false',
              DRY_RUN: dryRun,
              IS_BOT_AUTHOR: 'false',
              STUB_ACTOR: actor,
              STUB_WRITE_FAIL: writeFails ? '1' : '',
            },
            encoding: 'utf8',
          },
        );
        return {
          log: stdout,
          writes: readFileSync(join(dir, 'writes.log'), 'utf8'),
          fleet: readFileSync(join(dir, 'fleet.log'), 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const released = runRelease();
    expect(released.log).not.toContain('FELLTHROUGH');
    expect(released.writes).toContain('<!-- autofix-budget-reached -->');
    // The fleet row describes what happened: it is written by the DELETE's
    // success branch, so it can only appear once the label is actually gone.
    expect(released.fleet).toContain('budget-spent|');
    expect(released.fleet).toContain('released');
    // The release is the URI-encoded REST DELETE every other site uses, and
    // it never APPLIES the escalation label — a deferred release deletes the
    // one its own pause applied, which is the opposite write.
    expect(released.writes).toContain('labels/autofix%2Ftakeover');
    expect(released.writes).not.toContain('labels[]=autofix/needs-human');
    expect(released.writes).toContain('labels/autofix%2Fneeds-human');
    // The note precedes the DELETE, so a failed removal retries next tick
    // with the note already dedup'd.
    expect(released.writes.indexOf('autofix-budget-reached')).toBeLessThan(
      released.writes.indexOf('labels/autofix%2Ftakeover'),
    );
    // Per-window dedup: a notice newer than the anchor suppresses the
    // comment but NOT the DELETE (a failed removal must still retry).
    const noticed = runRelease({
      notices: [
        {
          user: { login: 'qwen-code-dev-bot' },
          created_at: '2026-07-18T11:00:00Z',
          body: '🏁 … <!-- autofix-budget-reached -->',
        },
      ],
    });
    expect(noticed.writes).not.toContain('autofix-budget-reached');
    expect(noticed.writes).toContain('labels/autofix%2Ftakeover');
    // The dedup has TWO filters, and the fixture above satisfies both: a
    // newer notice from the bot. Each filter on its own must still be load
    // bearing — a human-quoted marker must not suppress the note…
    const quoted = runRelease({
      notices: [
        {
          user: { login: 'maint-a' },
          created_at: '2026-07-18T11:00:00Z',
          body: '🏁 … <!-- autofix-budget-reached -->',
        },
      ],
    });
    expect(quoted.writes).toContain('autofix-budget-reached');
    // …and a bot notice from BEFORE the anchor must not either.
    const older = runRelease({
      notices: [
        {
          user: { login: 'qwen-code-dev-bot' },
          created_at: '2026-07-18T09:00:00Z',
          body: '🏁 … <!-- autofix-budget-reached -->',
        },
      ],
    });
    expect(older.writes).toContain('autofix-budget-reached');
    // A failed DELETE only warns: the scan carries on to the next PR, and the
    // fleet row stays absent because nothing was released. Unwrapping the
    // `if !` here aborts the whole scan on one transient 502.
    const failedDelete = runRelease({ writeFails: true });
    expect(failedDelete.log).toContain('after budget failed');
    expect(failedDelete.fleet).not.toContain('released');
    expect(failedDelete.log).not.toContain('FELLTHROUGH');
    // The PR is still managed, so its escalation (if any) stays too.
    expect(failedDelete.writes).not.toContain('labels/autofix%2Fneeds-human');

    // Fail-closed and consent gates: none of these write anything.
    for (const variant of [
      { labelsJson: '' },
      { labelsJson: '{"labels":[{"name":"autofix/skip"}]}' },
      { labelsJson: '{"labels":[{"name":"autofix/managed"}]}' },
      { actor: 'somebody-else' },
      { dryRun: 'true' },
    ]) {
      const skipped = runRelease(variant);
      expect(skipped.writes).toBe('');
      expect(skipped.log).not.toContain('FELLTHROUGH');
      // …and a skipped release never claims one in the fleet table either.
      expect(skipped.fleet).not.toContain('released');
    }

    // The OUTER entry condition is the only clause that lets a no-op-only
    // window end: two no-op rounds leave ROUND at 0, so the cap half never
    // fires on its own and the PR would stay managed forever.
    const gate = reviewScanJob.match(
      /(if \[\[ "\$\{ROUND\}" -ge "\$\{EFF_MAX_ROUNDS\}" \|\| "\$\{BUDGET_SPENT\}" == 'true' \]\]; then)/,
    )?.[1];
    expect(gate).toBeTruthy();
    const enters = (round, eff, spent) =>
      execFileSync(
        'bash',
        [
          '-c',
          `ROUND='${round}'\nEFF_MAX_ROUNDS='${eff}'\nBUDGET_SPENT='${spent}'\n${gate}\necho ENTER\nfi`,
        ],
        { encoding: 'utf8' },
      ).includes('ENTER');
    expect(enters('0', '2', 'true')).toBe(true);
    expect(enters('0', '2', 'false')).toBe(false);

    // The BOT-authored half of the same branch: the release is skipped and
    // the copy names the budget rather than a round cap the PR never hit.
    const boundary = reviewScanJob.match(
      /(if \[\[ "\$\{ROUND\}" -ge "\$\{EFF_MAX_ROUNDS\}" \|\| "\$\{BUDGET_SPENT\}" == 'true' \]\]; then[\s\S]*?\n {12}fi)/,
    )?.[1];
    expect(boundary).toBeTruthy();
    const runBoundary = ({
      botAuthor = 'true',
      halted = 'false',
      forcedPr = '',
      eventName = 'schedule',
      spent = 'true',
      round = '0',
      used = '3',
      nhPresent = false,
      nhDeleteFails = '',
    } = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-budget-boundary-'));
      try {
        writeFileSync(join(dir, 'ic.json'), '[]');
        writeFileSync(
          join(dir, 'labels.json'),
          JSON.stringify({
            labels: [
              { name: 'autofix/takeover' },
              ...(nhPresent ? [{ name: 'autofix/needs-human' }] : []),
            ],
          }),
        );
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            'if [[ "$1" == "pr" && "$2" == "view" ]]; then cat ' +
              join(dir, 'labels.json') +
              '; exit 0; fi',
            'if [[ "$1" == "api" && "$2" == "user" ]]; then printf "%s" "$STUB_ACTOR"; exit 0; fi',
            'echo "WRITE $*" >> ' + join(dir, 'writes.log'),
            'if [[ -n "${STUB_NH_FAIL:-}" && "$*" == *"labels/autofix%2Fneeds-human"* ]]; then echo "${STUB_NH_FAIL}" >&2; exit 1; fi',
            'if [[ -n "${STUB_WRITE_FAIL:-}" && "$*" == *"labels/"* ]]; then echo "HTTP 502" >&2; exit 1; fi',
            'exit 0',
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        writeFileSync(join(dir, 'writes.log'), '');
        writeFileSync(join(dir, 'fleet.log'), '');
        const stdout = execFileSync(
          'bash',
          [
            '-c',
            `fleet_row() { printf '%s|%s\\n' "$2" "$3" >> ${join(dir, 'fleet.log')}; }\nfor _ in 1; do\n${boundary.replace(/\n {12}/g, '\n')}\necho FELLTHROUGH\ndone`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              WORKDIR: dir,
              PR: '7165',
              REPO: 'QwenLM/qwen-code',
              TAKEOVER_LABEL: 'autofix/takeover',
              SKIP_LABEL: 'autofix/skip',
              NEEDS_HUMAN_LABEL: 'autofix/needs-human',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              REARM_KEY: 'K1',
              ROUND_BUDGET: '3',
              ROUND: round,
              EFF_MAX_ROUNDS: '3',
              BUDGET_USED: used,
              BUDGET_HALTED: halted,
              FORCED_PR: forcedPr,
              EVENT_NAME: eventName,
              TIMEOUT_WINDOW_CAP: '3',
              BUDGET_SPENT: spent,
              DRY_RUN: 'false',
              IS_BOT_AUTHOR: botAuthor,
              DISPATCH_SOURCE: 'scan',
              STUB_ACTOR: 'qwen-code-dev-bot',
              STUB_NH_FAIL: nhDeleteFails,
              HAS_TAKEOVER: 'true',
              TAKEOVER_COMMAND: '@qwen-code /takeover',
              RETRY_COMMAND: '@qwen-code /retry',
            },
            encoding: 'utf8',
          },
        );
        return {
          log: stdout,
          writes: readFileSync(join(dir, 'writes.log'), 'utf8'),
          fleet: readFileSync(join(dir, 'fleet.log'), 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const bot = runBoundary();
    // No label DELETE on a bot-authored PR…
    expect(bot.writes).not.toContain('autofix%2Ftakeover');
    // …and the notice names the budget, not a cap this PR never reached.
    expect(bot.log).toContain('budget spent');
    expect(bot.log).not.toContain('hit the round cap');
    expect(bot.fleet).toContain('budget-spent');

    // The two suppressors on the same gate, on their failing side: a halted
    // engagement (the breaker fired on the round that spent the budget) and a
    // real forced dispatch both skip the release and land on the paused path.
    // Deleting either clause from the gate leaves these green without them.
    const haltedNow = runBoundary({ botAuthor: 'false', halted: 'true' });
    expect(haltedNow.writes).not.toContain('autofix%2Ftakeover');
    expect(haltedNow.log).toContain('budget spent');
    expect(haltedNow.fleet).toContain('needs a human');

    const forced = runBoundary({
      botAuthor: 'false',
      forcedPr: '7165',
      eventName: 'workflow_dispatch',
    });
    expect(forced.writes).not.toContain('autofix%2Ftakeover');
    // The deferred release pauses FIRST, so the notices a maintainer reads
    // must quote the attempts the budget counts (3/3) — ROUND is still 0
    // here, and '0/3' would name a cap this PR never reached.
    expect(forced.writes).toContain('(3/3)');
    expect(forced.writes).not.toContain('(0/3)');
    expect(forced.writes).toContain('labels[]=autofix/needs-human');
    // An ordinary cap keeps quoting ROUND: the substitution is budget-only.
    // The attempt count differs here, so always quoting it would show (1/3).
    const capped = runBoundary({
      botAuthor: 'false',
      spent: 'false',
      round: '3',
      used: '1',
      forcedPr: '7165',
      eventName: 'workflow_dispatch',
    });
    expect(capped.writes).toContain('(3/3)');
    expect(capped.writes).not.toContain('(1/3)');
    expect(capped.writes).not.toContain('labels/autofix%2Fneeds-human');

    // …and the same dispatch identity on a passive event still releases.
    const targeted = runBoundary({
      botAuthor: 'false',
      forcedPr: '7165',
      eventName: 'pull_request',
    });
    expect(targeted.writes).toContain('labels/autofix%2Ftakeover');

    // The release that follows a deferred pause clears the escalation the
    // pause applied: the note says nothing is waiting on a human, so the
    // label must not survive it. 404 (never paused) is the common case.
    const deferred = runBoundary({ botAuthor: 'false', nhPresent: true });
    expect(deferred.writes).toContain(
      'DELETE repos/QwenLM/qwen-code/issues/7165/labels/autofix%2Fneeds-human',
    );
    expect(deferred.fleet).toContain('released');
    const neverPaused = runBoundary({
      botAuthor: 'false',
      nhPresent: true,
      nhDeleteFails: 'HTTP 404: Not Found',
    });
    expect(neverPaused.fleet).toContain('released');
    expect(neverPaused.log).not.toContain('removal failed after budget');
    // A real failure warns but still releases — the takeover DELETE already
    // landed, and holding the PR managed over a stale label would be worse.
    const nhDown = runBoundary({
      botAuthor: 'false',
      nhPresent: true,
      nhDeleteFails: 'HTTP 502: bad gateway',
    });
    expect(nhDown.fleet).toContain('released');
    expect(nhDown.log).toContain('removal failed after budget');
  });

  it('counts no-op attempts for a for-N budget and keeps breaker stops escalated', () => {
    // A no-op round writes its eval marker with the round UNCHANGED, so a
    // budget riding on ROUND would never spend on no-ops (P1). The budget
    // therefore counts markers. The same read fixes the breaker case: its
    // sentinel jump to MAX_ROUNDS writes no extra marker, so five failures in
    // a twenty-round window stay an escalation instead of a release (P2).
    const used = reviewScanJob.match(
      /(BUDGET_USED="\$\(jq[\s\S]*?BUDGET_SPENT=true)/,
    )?.[1];
    expect(used).toBeTruthy();
    const census = (markers, budget, floor = '') =>
      execFileSync(
        'bash',
        [
          '-c',
          `REARM_KEY='K1'\nROUND_BUDGET='${budget}'\nBUDGET_FLOOR='${floor}'\nMARKERS='${JSON.stringify(markers)}'\n${used.replace(/\n {12}/g, '\n')}\nprintf '%s|%s' "$BUDGET_USED" "$BUDGET_SPENT"`,
        ],
        { encoding: 'utf8' },
      ).trim();
    const spent = (markers, budget, floor = '') => {
      const [count, isSpent] = census(markers, budget, floor).split('|');
      return `${count} ${isSpent}`;
    };
    const mk = (win, round, ts = '2026-07-18T10:00:00Z') => ({
      ts,
      round,
      win,
      at: '',
    });
    // One no-op attempt spends a one-round budget…
    expect(spent([mk('K1', 0)], '1')).toBe('1 true');
    // …and is only one attempt of two.
    expect(spent([mk('K1', 0)], '2')).toBe('1 false');
    // The breaker sentinel (round=20 after five failures) is NOT a spent
    // twenty-round budget.
    expect(
      spent(
        [mk('K1', 1), mk('K1', 2), mk('K1', 3), mk('K1', 4), mk('K1', 20)],
        '20',
      ),
    ).toBe('5 false');
    // Per engagement: with no command floor every marker counts, and a
    // re-posted round (same ts + round) charges once.
    expect(spent([mk('OLD', 1)], '1')).toBe('1 true');
    expect(spent([mk('K1', 1), mk('K1', 1), mk('K1', 2)], '5')).toBe('2 false');
    // A PR without a budget never spends one.
    expect(spent([mk('K1', 1)], '0')).toBe('1 false');
    // Both census filters are load-bearing, and jq compares window keys as
    // STRINGS — where "none" sorts ABOVE every ISO timestamp. So a round from
    // before the first takeover must be excluded by the `win != "none"` clause,
    // not by the floor: without it a PR with prior autofix rounds would spend
    // a fresh `for 2` before running a round of it.
    const FLOOR = '2026-07-18T09:00:00Z';
    expect(census([mk('none', 1), mk('none', 2)], '2', FLOOR)).toBe('0|false');
    // …and an older engagement's marker must be excluded by the floor.
    expect(census([mk('2026-07-18T08:00:00Z', 1)], '1', FLOOR)).toBe('0|false');
    // A marker inside the engagement counts once, whatever its timestamp form.
    expect(
      census(
        [
          mk('2026-07-18T09:30:00Z', 1),
          mk('2026-07-18T09:40:00Z', 2, '9999-12-31T23:59:59Z'),
        ],
        '2',
        FLOOR,
      ),
    ).toBe('2|true');
    // The census is fed by the marker builder, so a legacy report (no `run=`)
    // must stay distinguishable: `run: (.[4] // "")` produced an EMPTY STRING,
    // and jq's `//` does not fall back for "" — so two DIFFERENT legacy reports
    // collapsed onto one key and a `for 2` window under-counted its attempts.
    const markersBuild = reviewScanJob.match(
      /(MARKERS="\$\(jq[\s\S]*?ic\.json"\)")/,
    )?.[1];
    expect(markersBuild).toBeTruthy();
    const legacyCensus = (bodies) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-legacy-census-'));
      try {
        writeFileSync(
          join(dir, 'ic.json'),
          JSON.stringify(
            bodies.map((body, i) => ({
              user: { login: 'qwen-code-dev-bot' },
              created_at: `2026-07-18T0${i + 1}:00:00Z`,
              body,
            })),
          ),
        );
        return execFileSync(
          'bash',
          [
            '-c',
            `AUTOFIX_BOT='qwen-code-dev-bot'\nWORKDIR='${dir}'\n${markersBuild}\nREARM_KEY='K1'\nROUND_BUDGET='2'\nBUDGET_FLOOR=''\n${used}\nprintf '%s' "$BUDGET_USED"`,
          ],
          { encoding: 'utf8' },
        ).trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(
      legacyCensus([
        '<!-- autofix-eval ts=2026-07-18T09:00:00Z acted=false round=0 win=K1 -->',
        '<!-- autofix-eval ts=2026-07-18T10:00:00Z acted=false round=0 win=K1 -->',
      ]),
    ).toBe('2');
    // A re-posted legacy marker (identical ts and round) still charges once.
    expect(
      legacyCensus([
        '<!-- autofix-eval ts=2026-07-18T09:00:00Z acted=false round=0 win=K1 -->',
        '<!-- autofix-eval ts=2026-07-18T09:00:00Z acted=false round=0 win=K1 -->',
      ]),
    ).toBe('1');
  });

  it('lets an explicit release close a spent budget, and keeps idle timeouts out of the halt', () => {
    // Two behaviours at the engagement floor:
    //  - `takeover-ack released` (an explicit `stop`, or a hand-removal) moves
    //    the floor, so no budget is read afterwards: a SPENT budget on a bot PR
    //    must not outlive the maintainer's own release, even though it does
    //    outlive the shepherd's silent one.
    //  - idle (silent-sandbox) timeouts write the sentinel too, and the
    //    cumulative breaker excludes them (af-073), so the halt census must
    //    subtract the same rounds or three infra wedges park a for-N window.
    const lines = reviewScanJob.split('\n');
    const slice = (from, count) => {
      const start = lines.findIndex((l) => l.includes(from));
      expect(start).toBeGreaterThanOrEqual(0);
      return lines
        .slice(start, start + count)
        .join('\n')
        .replace(/\n {12}/g, '\n');
    };
    const floorAndBudget = slice('BUDGET_FLOOR="$(', 2);
    const idleAndSentinels = slice('BUDGET_IDLE_RUNS="$(', 3);
    const run = (script) =>
      execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim();

    const dir = mkdtempSync(join(tmpdir(), 'autofix-floor-release-'));
    try {
      writeFileSync(
        join(dir, 'ic.json'),
        JSON.stringify([
          {
            user: { login: 'qwen-code-dev-bot' },
            created_at: '2026-07-18T10:00:00Z',
            body: '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 2 -->',
          },
          {
            user: { login: 'qwen-code-dev-bot' },
            created_at: '2026-07-18T11:00:00Z',
            body: '<!-- takeover-ack released -->',
          },
        ]),
      );
      expect(
        run(
          `AUTOFIX_BOT='qwen-code-dev-bot'\nWORKDIR='${dir}'\n${floorAndBudget}\nprintf '%s|%s' "$BUDGET_FLOOR" "$ROUND_BUDGET"`,
        ),
      ).toBe('2026-07-18T11:00:00Z|0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const sentinels = (idleRuns) => {
      const d2 = mkdtempSync(join(tmpdir(), 'autofix-idle-sentinel-'));
      try {
        writeFileSync(
          join(d2, 'ic.json'),
          JSON.stringify(
            idleRuns.map((r) => ({
              user: { login: 'qwen-code-dev-bot' },
              created_at: '2026-07-18T10:00:00Z',
              body:
                '⏸ AutoFix ran out of time before finishing (idle-timeout) ' +
                `[View job](https://x/actions/runs/${r}/job/1)`,
            })),
          ),
        );
        const markers = [1, 2, 3].map((i) => ({
          ts: '9999-12-31T23:59:59Z',
          round: i,
          win: 'T1',
          run: `${1000 + i}`,
          at: '',
        }));
        return run(
          `AUTOFIX_BOT='qwen-code-dev-bot'\nWORKDIR='${d2}'\nBUDGET_FLOOR=''\nMARKERS='${JSON.stringify(markers)}'\n${idleAndSentinels}\nprintf '%s' "$BUDGET_SENTINELS"`,
        );
      } finally {
        rmSync(d2, { recursive: true, force: true });
      }
    };
    expect(sentinels(['1001', '1002', '1003'])).toBe('0');
    expect(sentinels([])).toBe('3');
  });

  it('parses the run field in both eval-marker builders', () => {
    // The format change made `run=` mandatory at every write site and relaxed
    // six reader regexes, but nothing fed a `run=` body back through a reader:
    // reverting the optional group stayed green while production markers (all
    // carrying `run=`) stopped matching — an empty census, silently.
    const builders = {
      scan: reviewScanJob.match(/(MARKERS="\$\(jq[\s\S]*?ic\.json"\)")/)?.[1],
      prepare: workflow.match(/(LIVE_MARKS="\$\(jq[\s\S]*?ic\.json"\)")/)?.[1],
    };
    const body = (run) =>
      '<!-- autofix-eval ts=2026-07-18T09:00:00Z acted=true round=2 win=K1' +
      (run ? ` run=${run}` : '') +
      ' -->';
    for (const [name, builder] of Object.entries(builders)) {
      expect(builder, name).toBeTruthy();
      const dir = mkdtempSync(join(tmpdir(), `autofix-run-${name}-`));
      try {
        writeFileSync(
          join(dir, 'ic.json'),
          JSON.stringify([
            {
              user: { login: 'qwen-code-dev-bot' },
              created_at: '2026-07-18T10:00:00Z',
              body: body('1111'),
            },
            {
              user: { login: 'qwen-code-dev-bot' },
              created_at: '2026-07-18T11:00:00Z',
              body: body(null),
            },
          ]),
        );
        // Both builders print ONE array (compact for the scan, pretty for
        // prepare), so the inspection reads it as a single value.
        // Each builder assigns its own variable; the scan uses MARKERS, the
        // prepare leg LIVE_MARKS.
        const varName = name === 'scan' ? 'MARKERS' : 'LIVE_MARKS';
        const out = execFileSync(
          'bash',
          [
            '-c',
            `AUTOFIX_BOT='qwen-code-dev-bot'\nWORKDIR='${dir}'\n${builder.replace(/\n {10,12}/g, '\n')}\nprintf '%s' "$(jq -c 'map("\\(.round)|\\(.win)|\\(.run // "null")")' <<< "$${varName}")"`,
          ],
          { encoding: 'utf8' },
        ).trim();
        // The new marker parses its round, window and run; the legacy one still
        // parses round and window, and its run stays absent (null, not "").
        expect(out, name).toBe('["2|K1|1111","2|K1|null"]');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('reads the prepare budget from the engagement, and only while it is live', () => {
    // prepare mirrors the scan's census: the same engagement floor (a re-arm
    // carrying an eval marker does NOT open one) and the same liveness rule
    // (the label, or a bot PR whose budget is already spent). Both reads used
    // to be injected as literals by the discard tests, so a wrong key or a
    // dropped marker scan stayed green.
    const prepareReads = workflow.match(
      /(LIVE_BUDGET_FLOOR="\$\(jq[\s\S]*?LIVE_ROUND_BUDGET=0)/,
    )?.[1];
    expect(prepareReads).toBeTruthy();
    const read = ({
      comments,
      marks,
      takeover = 'true',
      author = 'maint-a',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-prepare-budget-'));
      try {
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(comments));
        return execFileSync(
          'bash',
          [
            '-c',
            `AUTOFIX_BOT='qwen-code-dev-bot'\nWORKDIR='${dir}'\nLIVE_TAKEOVER='${takeover}'\nLIVE_AUTHOR='${author}'\nLIVE_MARKS='${JSON.stringify(marks)}'\n${prepareReads.replace(/\n {10}/g, '\n')}\nprintf '%s|%s|%s' "$LIVE_ROUND_BUDGET" "$LIVE_ATTEMPTS" "$LIVE_BUDGET_SPENT"`,
          ],
          { encoding: 'utf8' },
        ).trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const ack = (at, budget) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: at,
      body: `<!-- takeover-ack engaged -->\n<!-- autofix-round-budget ${budget} -->`,
    });
    const rearm = (at) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: at,
      body: '<!-- autofix-eval ts=2026-07-18T09:00:00Z acted=true round=1 win=T1 -->\n<!-- autofix-rearm -->',
    });
    const mark = (win, round, run) => ({
      ts: '2026-07-18T09:00:00Z',
      round,
      win,
      run,
    });
    const T1 = '2026-07-18T10:00:00Z';
    const T2 = '2026-07-18T12:00:00Z';
    // The automatic re-arm advances the window key, but the budget rides on
    // the engagement: floor = the ack, budget = 2, two attempts, spent.
    expect(
      read({
        comments: [ack(T1, '2'), rearm(T2)],
        marks: [mark(T1, 1, 'r1'), mark(T2, 2, 'r2')],
      }),
    ).toBe('2|2|true');
    // A human release ends the budget: the label is gone, the author is not
    // the bot, so the panel reads nothing even though the marker is present.
    expect(
      read({
        comments: [ack(T1, '2'), rearm(T2)],
        marks: [mark(T1, 1, 'r1'), mark(T2, 2, 'r2')],
        takeover: 'false',
      }),
    ).toBe('0|2|true');
    // …but a SPENT budget on a bot-authored PR survives that removal, which is
    // what keeps rounds N+1..10 from running (R4-2).
    expect(
      read({
        comments: [ack(T1, '3'), rearm(T2)],
        marks: [mark(T1, 1, 'r1'), mark(T2, 2, 'r2'), mark(T2, 3, 'r3')],
        takeover: 'false',
        author: 'qwen-code-dev-bot',
      }),
    ).toBe('3|3|true');
  });

  it('discards a queued conflict round when the live window carries a budget', () => {
    // Conflicts are exempt from the superseded-window discard because they
    // stay actionable — but a NEW budgeted window must not admit work that
    // would run on the old cap, past the new engagement limit (P2).
    const stale = workflow.match(
      /(if \[\[ "\$\{STALE\}" != "true" && "\$\{WINDOW:-none\}" != "\$\{LIVE_REARM_KEY\}" && \( "\$\{CONFLICT\}" != "true" \|\| "\$\{LIVE_ROUND_BUDGET\}" -gt 0 \) \]\]; then[\s\S]*?\n {10}fi)/,
    )?.[1];
    expect(stale).toBeTruthy();
    const run = (conflict, budget) =>
      execFileSync(
        'bash',
        [
          '-c',
          `STALE=false\nWINDOW=old\nLIVE_REARM_KEY=new\nCONFLICT=${conflict}\nLIVE_ROUND_BUDGET=${budget}\n${stale.replace(/\n {10}/g, '\n')}\nprintf '%s' "$STALE"`,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n')
        .at(-1);
    // Unbudgeted re-arm: the conflict exemption is preserved.
    expect(run('true', '0')).toBe('false');
    // Budgeted live window: the queued conflict round is discarded.
    expect(run('true', '2')).toBe('true');
    // The non-conflict control was already discarded.
    expect(run('false', '0')).toBe('true');
  });

  it('inherits the budget across an automatic growth-audit re-arm', () => {
    // The audit's re-arm is what rebases the growth baseline, so it must stay
    // unconditional. The budget survives it because the scan reads budget and
    // spend per ENGAGEMENT: a command anchor opens one, an automatic re-arm
    // (that comment also carries an eval marker) does not.
    const fn = pushAndReportScript.match(
      /(emit_growth_audit_marker\(\) \{[\s\S]*?\n\})/,
    )?.[1];
    expect(fn).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), 'autofix-audit-rearm-'));
    try {
      writeFileSync(
        join(dir, 'ic.json'),
        JSON.stringify([
          {
            user: { login: 'qwen-code-dev-bot' },
            created_at: 'W1',
            body: '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 2 -->',
          },
        ]),
      );
      const out = execFileSync(
        'bash',
        [
          '-c',
          `KISS_AUDIT=true\nAUDIT_VERDICT='sound'\nGROWTH_BASE_WIN='W1'\nWINDOW='W1'\nWORKDIR='${dir}'\nAUTOFIX_BOT='qwen-code-dev-bot'\n${fn}\nemit_growth_audit_marker true`,
        ],
        { encoding: 'utf8' },
      );
      // A budgeted window still rebases: the carry is the scan's job.
      expect(out).toContain('<!-- autofix-rearm -->');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The scan's floor read: an automatic re-arm leaves it, a command moves it.
    const reads = reviewScanJob.match(
      /(BUDGET_FLOOR="\$\(jq[\s\S]*?ROUND_BUDGET="\$\(jq[\s\S]*?\)")/,
    )?.[1];
    expect(reads).toBeTruthy();
    const budgetAt = (comments) => {
      const d = mkdtempSync(join(tmpdir(), 'autofix-floor-'));
      try {
        writeFileSync(join(d, 'ic.json'), JSON.stringify(comments));
        return execFileSync(
          'bash',
          [
            '-c',
            `AUTOFIX_BOT='qwen-code-dev-bot'\nHAS_TAKEOVER='true'\nWORKDIR='${d}'\n${reads.replace(/\n {12}/g, '\n')}\nprintf '%s' "$ROUND_BUDGET"`,
          ],
          { encoding: 'utf8' },
        )
          .trim()
          .split('\n')
          .at(-1);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    };
    const bot = (at, body) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: at,
      body,
    });
    // Budget anchored by a command; an audit report re-arms after it.
    expect(
      budgetAt([
        bot(
          'T1',
          '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 2 -->',
        ),
        bot(
          'T2',
          '<!-- autofix-eval ts=x acted=false round=1 win=T1 -->\n<!-- autofix-rearm -->',
        ),
      ]),
    ).toBe('2');
    // A command re-arm AFTER it opens a fresh, unbudgeted engagement.
    expect(
      budgetAt([
        bot(
          'T1',
          '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 2 -->',
        ),
        bot(
          'T2',
          '<!-- autofix-eval ts=x acted=false round=1 win=T1 -->\n<!-- autofix-rearm -->',
        ),
        bot('T3', '<!-- autofix-rearm -->'),
      ]),
    ).toBe('0');
  });

  it('discards a same-window queued round once the attempt budget is spent', () => {
    // A sibling's no-op spends the last attempt without advancing ROUND or
    // changing the window key, so neither the superseded-window nor the round
    // cap sees it; prepare must mirror the scan's attempt census (P2).
    const block = workflow.match(
      /(if \[\[ "\$\{STALE\}" != "true" && "\$\{LIVE_ROUND_BUDGET\}" -gt 0 && "\$\{LIVE_ATTEMPTS\}" -ge "\$\{LIVE_ROUND_BUDGET\}" \]\]; then[\s\S]*?\n {10}fi)/,
    )?.[1];
    expect(block).toBeTruthy();
    const run = (attempts, budget) =>
      execFileSync(
        'bash',
        [
          '-c',
          `STALE=false\nLIVE_ATTEMPTS='${attempts}'\nLIVE_ROUND_BUDGET='${budget}'\n${block.replace(/\n {10}/g, '\n')}\nprintf '%s' "$STALE"`,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n')
        .at(-1);
    // One attempt spent of one: discard.
    expect(run('1', '1')).toBe('true');
    // One of two: still admitted.
    expect(run('1', '2')).toBe('false');
    // No budget: the ordinary paths decide.
    expect(run('1', '0')).toBe('false');
  });

  it('applies the needs-human escalation label at the cap and removes it on resume/release', () => {
    // The label contract: one env definition, one idempotent create with a
    // fixed color (a REST add of a missing label would mint a random one).
    // The create's `|| true` and the POST's `if !` guard are load-bearing
    // under the runner's `bash -e`: a create that fails once the label
    // exists, or a POST that aborts the scan on a transient 502, must not
    // ship green (R2-25).
    expect(workflow).toContain("NEEDS_HUMAN_LABEL: 'autofix/needs-human'");
    expect(reviewScanJob).toContain(
      'gh label create "${NEEDS_HUMAN_LABEL}" --repo "${REPO}" --color',
    );
    expect(reviewScanJob).toMatch(
      /gh label create "\$\{NEEDS_HUMAN_LABEL\}"[\s\S]{0,250}?2> \/dev\/null \|\| true/,
    );
    expect(reviewScanJob).toContain(
      'if ! gh api -X POST "repos/${REPO}/issues/${PR}/labels" -f "labels[]=${NEEDS_HUMAN_LABEL}"',
    );
    expect(reviewScanJob).toContain(
      '${NEEDS_HUMAN_LABEL} add failed for #${PR}; will retry next scan',
    );
    // The label write sits OUTSIDE the once-per-window comment dedup —
    // that is the bootstrap property: already-noticed PRs (paused before
    // this shipped) get labeled on the first scan after deploy. Assert on
    // ordering inside the cap branch: the label POST precedes the
    // CAP_NOTICED gate that guards only the comment.
    const labelPost = reviewScanJob.indexOf(
      '-f "labels[]=${NEEDS_HUMAN_LABEL}"',
    );
    const commentGate = reviewScanJob.indexOf('"${CAP_NOTICED}" == "0"');
    expect(labelPost).toBeGreaterThan(-1);
    expect(commentGate).toBeGreaterThan(-1);
    expect(labelPost).toBeLessThan(commentGate);
    // …but never BEFORE the live-consent recheck: a takeover label pulled
    // moments ago gets neither the notice nor the escalation label.
    const consentRecheck = reviewScanJob.indexOf(
      'cap notice skipped: consent changed since the snapshot',
    );
    expect(consentRecheck).toBeGreaterThan(-1);
    expect(consentRecheck).toBeLessThan(labelPost);
    // R3-1/R4-1: a takeover `unlabeled` EVENT newer than the window
    // suppresses the every-scan label POST — a released PR stays in the
    // scan candidate set with ROUND >= cap, so an unconditional POST would
    // re-add the escalation label the release just removed and ping-pong
    // with the shepherd's cleanup. R4-5: the gate only fires for
    // HUMAN-authored PRs (a bot PR released from takeover is still managed,
    // so it keeps the label at the strict cap). The gate sits BEFORE the
    // label POST.
    expect(reviewScanJob).toContain('RELEASE_ACKED=');
    expect(reviewScanJob).toContain('IS_BOT_AUTHOR=');
    expect(reviewScanJob).toContain(
      'cap label/notice skipped: PR was released after its last re-arm',
    );
    const releaseGate = reviewScanJob.indexOf(
      'elif [[ "${RELEASE_ACKED}" != "0" && "${IS_BOT_AUTHOR}" != "true" ]]; then',
    );
    expect(releaseGate).toBeGreaterThan(-1);
    expect(releaseGate).toBeLessThan(labelPost);
    // R4-5 residual: IS_BOT_AUTHOR must actually resolve from PR_META — the
    // fetch's field list must carry `author` and the jq must read
    // .author.login. Replay both so a field-list drift fails (a dead
    // IS_BOT_AUTHOR=false would suppress the label for bot PRs forever).
    const botAuthorJq = reviewScanJob.match(
      /IS_BOT_AUTHOR="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([^']+)' <<< "\$\{PR_META\}"\)"/,
    )?.[1];
    expect(botAuthorJq).toBeTruthy();
    const runBotAuthor = (login) =>
      execFileSync(
        'jq',
        ['-r', '--arg', 'ab', 'qwen-code-dev-bot', botAuthorJq],
        {
          encoding: 'utf8',
          input: JSON.stringify({ author: { login } }),
        },
      ).trim();
    expect(runBotAuthor('qwen-code-dev-bot')).toBe('true');
    expect(runBotAuthor('wenshao')).toBe('false');
    expect(runBotAuthor('')).toBe('false');
    // R4-15: the RELEASE_ACKED jq body (event marker + time direction) is
    // replayed — a `> $rt` → `< $rt` flip must fail, not ship green.
    const relAckJq = reviewScanJob.match(
      /RELEASE_ACKED="\$\(jq -r --arg tl "\$\{TAKEOVER_LABEL\}" --arg rt "\$\{NOTICE_RT\}" '([\s\S]*?)' "\$\{WORKDIR\}\/ev\.json"\)"/,
    )?.[1];
    expect(relAckJq).toBeTruthy();
    const runRelAck = (events, rt) =>
      execFileSync(
        'jq',
        ['-r', '--arg', 'tl', 'autofix/takeover', '--arg', 'rt', rt, relAckJq],
        { encoding: 'utf8', input: JSON.stringify(events) },
      ).trim();
    expect(
      runRelAck(
        [
          {
            event: 'unlabeled',
            label: { name: 'autofix/takeover' },
            created_at: '2026-08-06T00:00:00Z',
          },
        ],
        '2026-08-05T00:00:00Z',
      ),
    ).toBe('1');
    // ack older than the window → 0; no ack → 0.
    expect(
      runRelAck(
        [
          {
            event: 'unlabeled',
            label: { name: 'autofix/takeover' },
            created_at: '2026-08-04T00:00:00Z',
          },
        ],
        '2026-08-05T00:00:00Z',
      ),
    ).toBe('0');
    expect(runRelAck([{ event: 'labeled' }], '2026-08-05T00:00:00Z')).toBe('0');
    // R6-6: same-second boundary — a release at EXACTLY the window key
    // counts (>= tie-toward-released: a completed release must never be
    // re-escalated, R5-9).
    expect(
      runRelAck(
        [
          {
            event: 'unlabeled',
            label: { name: 'autofix/takeover' },
            created_at: '2026-08-05T00:00:00Z',
          },
        ],
        '2026-08-05T00:00:00Z',
      ),
    ).toBe('1');
    // R4-24: the gate's control-flow nesting is replayed — the label POST
    // must fire ONLY in the outer else arm (RELEASE_ACKED=0 or bot author),
    // never in the released arm. R7-3: elseIdx anchors on the OUTER else
    // (16-space indent — the inner else at 18 spaces introduces the
    // released echo, not the POST arm). R8-18: releasedIdx anchors on the
    // FULL released echo — the shared prefix alone resolves to the earlier
    // 'release history unreadable' echo, silently migrating the anchor.
    const gateBlock = reviewScanJob.match(
      /if \[\[ "\$\{SCAN_BOT_ACTOR\}" != "\$\{AUTOFIX_BOT\}" \]\]; then[\s\S]*?cap label\/notice skipped[\s\S]*?\n {16}fi/,
    )?.[0];
    expect(gateBlock).toBeTruthy();
    const releasedIdx = gateBlock.indexOf(
      'cap label/notice skipped: PR was released after its last re-arm',
    );
    const elseIdx = gateBlock.indexOf(
      '\n' + ' '.repeat(16) + 'else',
      releasedIdx,
    );
    const postIdx = gateBlock.indexOf(
      'gh api -X POST "repos/${REPO}/issues/${PR}/labels"',
    );
    expect(releasedIdx).toBeGreaterThan(-1);
    expect(elseIdx).toBeGreaterThan(releasedIdx);
    expect(postIdx).toBeGreaterThan(elseIdx);
    // The dry-run line covers both writes.
    expect(reviewScanJob).toContain(
      'DRY-RUN: would post cap-paused notice and apply ${NEEDS_HUMAN_LABEL}',
    );
    // Removal at every resume/release point — the URI-encoded REST DELETE
    // with 404 tolerance, same shape as the TAKEOVER_LABEL removal. Seven
    // sites: takeover-command re-arm, fresh engage, and stop; the ack
    // job's engage/release; the /retry marker; the scan's first-pickup ack;
    // and the scan's budget release (a deferred release paused first).
    const removals =
      workflow.match(
        /gh api -X DELETE "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/labels\/\$\(jq -rn --arg l "\$\{NEEDS_HUMAN_LABEL\}"/g,
      ) ?? [];
    expect(removals).toHaveLength(7);
    // R9-16: the escalation POST rides the cap detection exactly ONCE — a
    // duplicate outside the gate would re-add the label on every cap
    // detection of a released human PR (the R3-1/R4-1 ping-pong with the
    // shepherd's cleanup that this test cites).
    expect(
      workflow.match(
        /gh api -X POST "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/labels" -f "labels\[\]=\$\{NEEDS_HUMAN_LABEL\}"/g,
      ) ?? [],
    ).toHaveLength(1);
    // R4-17: the scan-side first-pickup DELETE must live in the engage-ack
    // SUCCESS branch — moved to the ack-failure path it would clear
    // needs-human when no engagement happened.
    const firstPickup = reviewScanJob.match(
      /if gh pr comment "\$\{PR\}" --repo "\$\{REPO\}" --body "\$\(printf '🤝 Takeover engaged[\s\S]*?; then([\s\S]*?)\n {16}else/,
    )?.[1];
    expect(firstPickup).toBeTruthy();
    expect(firstPickup).toContain(
      'gh api -X DELETE "repos/${REPO}/issues/${PR}/labels/$(jq -rn --arg l "${NEEDS_HUMAN_LABEL}"',
    );
    // Every removal tolerates the common 404 (never-paused PR).
    expect(
      workflow.match(/\$\{NEEDS_HUMAN_LABEL\} removal failed/g)?.length,
    ).toBe(7);
    // The ack job removes on a real engage or any release — but NOT on
    // base-refused (nothing changed), NOT on skip-blocked (management never
    // resumed), and NOT on a release onto a skip-frozen PR (nothing manages
    // or restores it — R4-3): both arms now require HAS_SKIP != 'true'.
    expect(workflow).toContain(
      '( "${ACK}" == \'released\' || "${ACK}" == \'engaged\' ) && "${HAS_SKIP}" != \'true\'',
    );
  });

  it('backs off idle candidates without spending inspection budget', () => {
    // Measured 2026-07-29: 28 open takeover PRs, 8 idle in "nothing new"
    // state for 10+ hours. Every idle inspection costs a unit of the
    // shared MAX_CANDIDATE_INSPECTIONS budget and a slice of the serial
    // API walk (a few fewer gh round-trips per scan; the #8002 delay was
    // queue/startup, which the candidate loop cannot recover). Candidates
    // idle >24h are inspected on about one scan in four. The staleness
    // signal is the list's own updatedAt — no API call, and no
    // per-candidate process fork either: one jq builds the idle SET, and
    // the loop tests membership like the busy skip does.
    expect(
      (reviewScanJob.match(/--json [^\n]*\bupdatedAt\b/g) ?? []).length,
    ).toBe(2);
    expect(reviewScanJob).toContain(`IDLE_CUTOFF="$(date -u -d '24 hours ago'`);
    // The slot is a time quantum mod 4 keyed against PR % 4 (same quantum
    // family as ROT_OFF). The exact quantum is deliberately NOT pinned:
    // against the real irregular scan cadence (~40-70 min gaps, not */10)
    // no constant quantum bounds the gap — the wait is geometric (measured
    // median ~2h, p90 ~6h) — and 3600 s actually measures better on p90/max
    // than 600 s, so CI must not forbid a future quantum change. The
    // behavioral replay below (which passes slotNow explicitly) protects
    // the slot logic; this pin only asserts the mod-4 time-quantum shape.
    expect(reviewScanJob).toMatch(
      /IDLE_SLOT_NOW="\$\(\(.*\$\(date -u \+%s\) \/ \d+\) % 4 \)\)"/,
    );
    expect(reviewScanJob).toContain(
      'inspected ~1 scan in 4 (median ~2h, p90 ~6h)',
    );
    // Fail-open on the forced-dispatch path: it never builds the list
    // files, so the set stays empty and a forced PR is always inspected.
    expect(reviewScanJob).toContain("IDLE_PRS=' '");
    expect(reviewScanJob).toMatch(
      /if \[\[ -f "\$\{WORKDIR\}\/bot-prs\.json" && -f "\$\{WORKDIR\}\/takeover-prs\.json" \]\]; then\n\s+IDLE_CUTOFF=/,
    );

    // Behavioral replay of the set builder + skip predicate (the string
    // pins alone cannot catch a flipped comparison or slot equality):
    // run the real jq and the real predicate over four candidate shapes.
    const setSrc = reviewScanJob.match(
      /IDLE_PRS=" \$\(jq -rs[\s\S]*?\) "/,
    )?.[0];
    expect(setSrc).toBeTruthy();
    expect(setSrc).toContain('takeover-prs.json');
    const predSrc = reviewScanJob.match(
      /if \[\[ "\$\{IDLE_PRS\}" == \*" \$\{PR\} "\* &&[^\n]*\]\]; then/,
    )?.[0];
    expect(predSrc).toBeTruthy();
    const runBackoff = ({
      pr,
      updatedAt,
      slotNow,
      listed = true,
      inTakeover = false,
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'idle-backoff-'));
      try {
        const row = listed
          ? [{ number: Number(pr), updatedAt }]
          : [{ number: 99999, updatedAt: '2026-01-01T00:00:00Z' }];
        writeFileSync(
          join(dir, 'bot-prs.json'),
          inTakeover ? '[]' : JSON.stringify(row),
        );
        writeFileSync(
          join(dir, 'takeover-prs.json'),
          inTakeover ? JSON.stringify(row) : '[]',
        );
        return execFileSync(
          'bash',
          [
            '-c',
            [
              'set -uo pipefail',
              `WORKDIR='${dir}'`,
              `IDLE_CUTOFF='2026-07-28T12:00:00Z'`,
              setSrc,
              `IDLE_SLOT_NOW='${slotNow}'`,
              `PR='${pr}'`,
              `${predSrc} printf skip; else printf inspect; fi`,
            ].join('\n'),
          ],
          { encoding: 'utf8' },
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // Idle and out of slot → deferred (8001 % 4 = 1).
    expect(
      runBackoff({ pr: '8001', updatedAt: '2026-07-27T00:00:00Z', slotNow: 0 }),
    ).toBe('skip');
    // Idle but IN its slot → inspected (its slot matched this scan).
    expect(
      runBackoff({ pr: '8001', updatedAt: '2026-07-27T00:00:00Z', slotNow: 1 }),
    ).toBe('inspect');
    // Fresh activity → inspected regardless of slot.
    expect(
      runBackoff({ pr: '8001', updatedAt: '2026-07-28T13:00:00Z', slotNow: 0 }),
    ).toBe('inspect');
    // Missing from the lookup (forced-dispatch shape) → inspected.
    expect(
      runBackoff({
        pr: '8001',
        updatedAt: '2026-07-27T00:00:00Z',
        slotNow: 0,
        listed: false,
      }),
    ).toBe('inspect');

    // Null/empty updatedAt (defensive guard) → inspected, not idle.
    expect(runBackoff({ pr: '8001', updatedAt: null, slotNow: 0 })).toBe(
      'inspect',
    );
    // Idle candidate in takeover-prs.json (the cohort this targets) → deferred.
    expect(
      runBackoff({
        pr: '8001',
        updatedAt: '2026-07-27T00:00:00Z',
        slotNow: 0,
        inTakeover: true,
      }),
    ).toBe('skip');

    // Visible in the fleet dashboard, like the busy skip.
    expect(reviewScanJob).toContain("'idle-backoff'");
    // The workflow comment must not claim the 10-target cap is relieved —
    // idle candidates hit `continue` before the TARGETS append, so they
    // never contend for it; the real win is inspection budget + walk
    // latency, and the comment says so.
    expect(designDoc).toContain('Idle PRs never reach the\n10-target budget');
    // The two scan-only signals updatedAt cannot see are named, not
    // papered over by an absolute invariant.
    expect(designDoc).toContain('base conflict');
    expect(designDoc).toContain('still-red checks');
  });

  it('fails closed on busy-enumeration failure, keeps explicit dispatches, and signals the issue phase', () => {
    // Measured 2026-08-16 (#9296): a swallowed enumeration failure
    // re-dispatched PRs with live legs. The fail-closed block must (a) empty
    // the candidate set, (b) keep ONLY explicit workflow_dispatch dispatches
    // (FORCED_PR is also set for trusted pull_request_review scans — those
    // stay fail-closed), (c) emit enum_failed so the scheduled issue phase
    // cannot flip ON over an emptied set (the scan exits 0, so has_targets
    // alone would read exactly like "no PR needs work"), and (d) carry the
    // underlying error tail — transient API instability and PAT decay need
    // different oncall responses. Replay the block VERBATIM with a stubbed
    // gh: the string pins alone would stay green on a flipped carve-out or a
    // dropped enum_failed echo.
    expect(reviewScanJob).toContain('BUSY_ENUM_OK=1');
    expect(reviewScanJob).toContain(
      "enum_failed: '${{ steps.scan.outputs.enum_failed }}'",
    );
    const enumBlock = reviewScanJob.match(
      /BUSY_PRS=' '\n[\s\S]*?rm -f "\$\{BUSY_ENUM_ERR\}"/,
    )?.[0];
    expect(enumBlock).toBeTruthy();
    // The carve-out is bounded to explicit dispatches (the cap-refused gate
    // splits on EVENT_NAME the same way).
    expect(enumBlock).toContain(
      'if [[ -z "${FORCED_PR}" || "${EVENT_NAME}" != \'workflow_dispatch\' ]]; then',
    );
    // The warning and the fleet row carry the captured error tail.
    expect(enumBlock).toContain(
      'failing closed: no scan targets dispatched this pass${BUSY_ENUM_ERR_TAIL:+ — last error: ${BUSY_ENUM_ERR_TAIL}}',
    );
    const runEnum = ({
      listAnswer = '',
      listError = '',
      viewAnswer = '',
      viewError = '',
      forcedPr = '',
      eventName = 'schedule',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-enum-'));
      try {
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            '# Emulate the gh CLI contract: answer with the fixture payload,',
            '# applying the --jq filter when one is passed (like real gh).',
            "jq_filter=''",
            'positional=()',
            'while [[ $# -gt 0 ]]; do',
            '  case "$1" in',
            '    --jq) jq_filter="$2"; shift 2 ;;',
            '    *) positional+=("$1"); shift ;;',
            '  esac',
            'done',
            'set -- "${positional[@]}"',
            'if [[ "$1" == "api" ]]; then',
            '  if [[ -n "${ENUM_LIST_ERROR}" ]]; then printf \'%s\' "${ENUM_LIST_ERROR}" >&2; exit 1; fi',
            '  payload="${ENUM_LIST_ANSWER}"',
            'elif [[ "$1" == "run" && "$2" == "view" ]]; then',
            '  if [[ -n "${ENUM_VIEW_ERROR}" ]]; then printf \'%s\' "${ENUM_VIEW_ERROR}" >&2; exit 1; fi',
            '  payload="${ENUM_VIEW_ANSWER}"',
            'else',
            '  exit 0',
            'fi',
            'if [[ -n "$jq_filter" ]]; then printf \'%s\' "$payload" | jq -r "$jq_filter"; else printf \'%s\' "$payload"; fi',
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        const outFile = join(dir, 'out.txt');
        const fleetFile = join(dir, 'fleet.tsv');
        writeFileSync(outFile, '');
        writeFileSync(fleetFile, '');
        const stdout = execFileSync(
          'bash',
          [
            '-c',
            [
              'set -uo pipefail',
              `FLEET_FILE='${fleetFile}'`,
              'fleet_row() { printf \'%s\\t%s\\t%s\\n\' "$1" "$2" "$3" >> "${FLEET_FILE}"; }',
              "CANDIDATES='101 102'",
              enumBlock.replace(/\n {10}/g, '\n'),
              'printf \'CANDIDATES=[%s]|BUSY=[%s]\' "${CANDIDATES}" "${BUSY_PRS}"',
            ].join('\n'),
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              FORCED_PR: forcedPr,
              EVENT_NAME: eventName,
              REPO: 'QwenLM/qwen-code',
              GITHUB_OUTPUT: outFile,
              ENUM_LIST_ANSWER: listAnswer,
              ENUM_LIST_ERROR: listError,
              ENUM_VIEW_ANSWER: viewAnswer,
              ENUM_VIEW_ERROR: viewError,
            },
            encoding: 'utf8',
          },
        );
        return {
          candidates: stdout.match(/CANDIDATES=\[(.*)\]\|/)?.[1],
          busy: stdout.match(/BUSY=\[(.*)\]/)?.[1],
          out: readFileSync(outFile, 'utf8'),
          fleet: readFileSync(fleetFile, 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // A run-list failure empties the candidates on a scheduled scan and
    // emits the issue-phase signal with the error tail attached.
    const listFailed = runEnum({ listError: 'HTTP 502: bad gateway' });
    expect(listFailed.candidates).toBe('');
    expect(listFailed.out).toContain('enum_failed=true');
    expect(listFailed.fleet).toContain('fail-closed');
    expect(listFailed.fleet).toContain('HTTP 502: bad gateway');
    // A jobs-view failure mid-enumeration fails closed the same way.
    const viewFailed = runEnum({
      listAnswer: JSON.stringify({ workflow_runs: [{ id: 101 }] }),
      viewError: 'HTTP 500',
    });
    expect(viewFailed.candidates).toBe('');
    expect(viewFailed.out).toContain('enum_failed=true');
    expect(viewFailed.fleet).toContain('HTTP 500');
    // A healthy enumeration accumulates the busy set and keeps candidates.
    const ok = runEnum({
      listAnswer: JSON.stringify({ workflow_runs: [{ id: 101 }] }),
      viewAnswer: JSON.stringify({
        jobs: [
          { name: 'review-address (101, round 2)', status: 'in_progress' },
        ],
      }),
    });
    expect(ok.candidates).toBe('101 102');
    expect(ok.busy).toBe(' 101 ');
    expect(ok.out).not.toContain('enum_failed');
    expect(ok.fleet).not.toContain('fail-closed');
    // ONLY an explicit workflow_dispatch dispatch keeps its candidates
    // through an enumeration failure...
    const explicit = runEnum({
      listError: 'x',
      forcedPr: '77',
      eventName: 'workflow_dispatch',
    });
    expect(explicit.candidates).toBe('101 102');
    expect(explicit.out).toContain('enum_failed=true');
    // ...a trusted pull_request_review scan ALSO carries FORCED_PR but is
    // not an explicit dispatch and stays fail-closed.
    const reviewEvent = runEnum({
      listError: 'x',
      forcedPr: '77',
      eventName: 'pull_request_review',
    });
    expect(reviewEvent.candidates).toBe('');
  });

  it('pins the dispatch-pending marker lifecycle across its check, stamp, and release sites', () => {
    // The marker closes the dispatch→leg visibility window (#9296). Its
    // reader and writers live in three different steps; a context mismatch
    // between them leaves the marker permanently unread, and a flipped TTL
    // comparison re-opens the duplicate window — pin both behaviorally, and
    // pin the HAS_PENDING_CHECKS exemption that keeps a stranded marker from
    // blocking past its TTL.
    expect(workflow).toContain(
      "DISPATCH_STATUS_CONTEXT: 'qwen-autofix/dispatch-pending'",
    );
    expect(workflow).toContain("DISPATCH_STATUS_TTL_MINUTES: '30'");
    expect(reviewScanJob).toContain(
      'DISPATCH_CUTOFF="$(date -u -d "${DISPATCH_STATUS_TTL_MINUTES} minutes ago"',
    );
    // The freshness predicate's comparison direction: flipped, fresh markers
    // would pass and stale markers block.
    expect(reviewScanJob).toContain('select((.startedAt // "") > $cut)');
    // Behavioral replay of the scan-side skip predicate over fixture
    // rollups.
    const markerCheck = reviewScanJob.match(
      /if jq -e --arg ctx "\$\{DISPATCH_STATUS_CONTEXT\}" --arg cut "\$\{DISPATCH_CUTOFF\}" '[\s\S]*?' <<< "\$\{PR_META\}" > \/dev\/null; then/,
    )?.[0];
    expect(markerCheck).toBeTruthy();
    const runMarkerCheck = (rollup) =>
      execFileSync(
        'bash',
        [
          '-c',
          `${markerCheck.replace(/\n {12}/g, '\n')} printf skip; else printf pass; fi`,
        ],
        {
          env: {
            ...process.env,
            DISPATCH_STATUS_CONTEXT: 'qwen-autofix/dispatch-pending',
            DISPATCH_CUTOFF: '2026-08-17T06:00:00Z',
            PR_META: JSON.stringify({ statusCheckRollup: rollup }),
          },
          encoding: 'utf8',
        },
      );
    const marker = (
      state,
      startedAt,
      context = 'qwen-autofix/dispatch-pending',
    ) => ({
      __typename: 'StatusContext',
      context,
      state,
      startedAt,
    });
    // Fresh PENDING marker → busy.
    expect(runMarkerCheck([marker('PENDING', '2026-08-17T06:30:00Z')])).toBe(
      'skip',
    );
    // Stale PENDING marker (past the TTL) → dispatchable again.
    expect(runMarkerCheck([marker('PENDING', '2026-08-17T05:00:00Z')])).toBe(
      'pass',
    );
    // The leg materialized (SUCCESS re-stamp) → dispatchable.
    expect(runMarkerCheck([marker('SUCCESS', '2026-08-17T06:30:00Z')])).toBe(
      'pass',
    );
    // A foreign status context → dispatchable (the marker is keyed exactly).
    expect(
      runMarkerCheck([marker('PENDING', '2026-08-17T06:30:00Z', 'other-ci')]),
    ).toBe('pass');
    // No rollup entries → dispatchable.
    expect(runMarkerCheck([])).toBe('pass');

    // A stranded marker must NOT keep blocking through the
    // HAS_PENDING_CHECKS gate after its TTL expired — it is exempt by its
    // own dispatch context BEFORE the staleness tiers apply: replay the
    // gate's jq over fixture rollups.
    const pendingGate = reviewScanJob.match(
      /HAS_PENDING_CHECKS="\$\(jq -r --arg cut "\$\{PENDING_CUTOFF\}" \\[\s\S]*?' <<< "\$\{CHECKS_JSON\}"\)"/,
    )?.[0];
    expect(pendingGate).toBeTruthy();
    expect(pendingGate).toContain('--arg ctx "${DISPATCH_STATUS_CONTEXT}"');
    expect(pendingGate).toContain('select((.context // "") != $ctx)');
    const runPendingGate = (checks) =>
      execFileSync(
        'bash',
        [
          '-c',
          `${pendingGate.replace(/\n {12}/g, '\n')}\nprintf '%s' "$HAS_PENDING_CHECKS"`,
        ],
        {
          env: {
            ...process.env,
            PENDING_CUTOFF: '2026-08-17T02:30:00Z',
            // 120 minutes earlier, mirroring 495 - 375 in production.
            PENDING_LONG_CUTOFF: '2026-08-17T00:30:00Z',
            NON_BLOCKING_CHECKS: '["review-pr"]',
            DISPATCH_STATUS_CONTEXT: 'qwen-autofix/dispatch-pending',
            CHECKS_JSON: JSON.stringify(checks),
          },
          encoding: 'utf8',
        },
      );
    const checkRun = (name, status, startedAt) => ({
      name,
      workflowName: 'CI',
      status,
      startedAt,
    });
    // A stranded marker ALONE blocks nobody...
    expect(runPendingGate([marker('PENDING', '2026-08-17T07:00:00Z')])).toBe(
      'false',
    );
    // ...a genuine in-flight check still blocks...
    expect(
      runPendingGate([
        checkRun('build', 'IN_PROGRESS', '2026-08-17T07:50:00Z'),
      ]),
    ).toBe('true');
    // ...including alongside the marker...
    expect(
      runPendingGate([
        marker('PENDING', '2026-08-17T07:00:00Z'),
        checkRun('build', 'IN_PROGRESS', '2026-08-17T07:50:00Z'),
      ]),
    ).toBe('true');
    // ...a non-autofix check stuck past the GENERAL 375-minute horizon is
    // aged out (the 495-minute long tier applies only to review-address
    // rows, proven by the between-cutoffs fixtures below)...
    expect(
      runPendingGate([
        checkRun('build', 'IN_PROGRESS', '2026-08-17T01:00:00Z'),
      ]),
    ).toBe('false');
    // The two tiers are per-NAME, not global: a non-autofix check started
    // BETWEEN the cutoffs (01:30 — after the long cut 00:30, before the
    // general cut 02:30) is aged out by the general bound, so a hung runner
    // does not block its PR for the extra two hours. A single global long
    // cutoff would return 'true' here.
    expect(
      runPendingGate([
        checkRun('build', 'IN_PROGRESS', '2026-08-17T01:30:00Z'),
      ]),
    ).toBe('false');
    // The SAME start time on a review-address row still blocks: that row
    // alone legitimately runs past the general bound (465m job cap).
    expect(
      runPendingGate([
        {
          name: 'review-address (16408, feat/x)',
          workflowName: 'Qwen Autofix',
          status: 'IN_PROGRESS',
          startedAt: '2026-08-17T01:30:00Z',
        },
      ]),
    ).toBe('true');
    // ...and a review-address row older than even the long bound ages out.
    expect(
      runPendingGate([
        {
          name: 'review-address (16408, feat/x)',
          workflowName: 'Qwen Autofix',
          status: 'IN_PROGRESS',
          startedAt: '2026-08-16T23:00:00Z',
        },
      ]),
    ).toBe('false');
    // ...and a foreign PENDING status context still blocks (the exemption is
    // exactly the marker's own context).
    expect(
      runPendingGate([marker('PENDING', '2026-08-17T07:50:00Z', 'other-ci')]),
    ).toBe('true');

    // The design record this gate cites (af-101) describes BOTH horizons —
    // derive each bound from the workflow so the pins track PENDING_STALE_MIN
    // and PENDING_LONG_STALE_MIN, then require the doc to agree. Naming the
    // job cap itself instead computes a 0-minute margin and invites squeezing
    // the long bound down to the cap, which ages a live review-address run
    // out mid-flight.
    const pendingStaleMin = reviewScanJob.match(/PENDING_STALE_MIN=(\d+)/)?.[1];
    expect(pendingStaleMin).toBeTruthy();
    expect(designDoc).toContain(`${pendingStaleMin}-minute horizon`);
    const pendingLongMin = reviewScanJob.match(
      /PENDING_LONG_STALE_MIN=(\d+)/,
    )?.[1];
    expect(pendingLongMin).toBeTruthy();
    expect(designDoc).toContain(`${pendingLongMin}-minute long horizon`);

    // The heartbeat design doc states the round length its age cap is
    // sized against — derive it from the address step's self-hosted cap
    // so the prose cannot drift back to the pre-split envelope. Against
    // the old "≤130-minute agent step" text the regex does not match and
    // this pin is red.
    const heartbeatDoc = readFileSync(
      'docs/design/autofix-round-heartbeat.md',
      'utf8',
    );
    const heartbeatStepMin = Number(
      heartbeatDoc.match(/(\d+)-minute self-hosted agent step/)?.[1],
    );
    const addressStepText =
      workflow.match(
        /- name: 'Triage and address'[\s\S]*?(?=\n {6}- name: )/,
      )?.[0] ?? '';
    // Fail closed on BOTH sides: a step rename plus a doc reword would
    // otherwise leave NaN === NaN, which Object.is (toBe) passes.
    expect(addressStepText, 'Triage and address step block').toBeTruthy();
    expect(Number.isFinite(heartbeatStepMin), 'heartbeat doc step length').toBe(
      true,
    );
    expect(heartbeatStepMin).toBe(stepCapsOf(addressStepText).selfHosted);

    // The age cap must outlive setup + the address step (the gate kills
    // the loop, so the job envelope is not the bound), and the shipped
    // default must sit inside the magnitude guard that actually bounds
    // the orphan's PAT window — derive both from the script so the prose
    // and the constants cannot re-drift (R1-2 round 3).
    const heartbeatScript = readFileSync(
      '.github/scripts/autofix-status-heartbeat.sh',
      'utf8',
    );
    const hbDefaultS = Number(
      heartbeatScript.match(/HB_MAX_AGE_SECONDS:-(\d+)/)?.[1],
    );
    expect(Number.isFinite(hbDefaultS), 'HB_MAX_AGE_SECONDS default').toBe(
      true,
    );
    const setupRowMin = Number(designDoc.match(/\n {2}setup +(\d+)\n/)?.[1]);
    expect(Number.isFinite(setupRowMin), 'af-050 setup row').toBe(true);
    expect(hbDefaultS / 60).toBeGreaterThan(
      setupRowMin + stepCapsOf(addressStepText).selfHosted,
    );
    const hbGuard = heartbeatScript.match(
      /\(\( max_age >= (\d+) && max_age <= (\d+) \)\)/,
    );
    expect(hbGuard, 'max_age magnitude guard').toBeTruthy();
    expect(hbDefaultS).toBeGreaterThanOrEqual(Number(hbGuard[1]));
    expect(hbDefaultS).toBeLessThanOrEqual(Number(hbGuard[2]));

    // Writer/reader identity: all three status writes and both readers bind
    // the SAME context variable — a mismatch on any site leaves the marker
    // permanently unread (the fork-bridge tests pin their cross-site signal
    // the same way).
    const stampSites =
      workflow.match(
        /gh api "repos\/\$\{REPO\}\/statuses\/[^"]+" -X POST \\\n\s*-f state="\w+" -f context="\$\{DISPATCH_STATUS_CONTEXT\}"/g,
      ) ?? [];
    expect(stampSites).toHaveLength(3);
    expect(
      (reviewScanJob.match(/--arg ctx "\$\{DISPATCH_STATUS_CONTEXT\}"/g) ?? [])
        .length,
    ).toBe(2);
    // Every write site is guarded same-repo and dry-run: fork head shas are
    // absent from this repo's object store, and a dry run must leave no
    // real, PR-visible status behind.
    expect(reviewScanJob).toContain(
      'if [[ "${DRY_RUN}" != "true" && "${HEAD_REPO_FULL}" == "${REPO}" ]]; then',
    );
    expect(prepareBranchAndFeedbackStep).toContain(
      'if [[ "${DRY_RUN}" != "true" && "${HEAD_REPO:-${REPO}}" == "${REPO}" ]]; then',
    );
    expect(prepareBranchAndFeedbackStep).toContain(
      "DRY_RUN: '${{ needs.route.outputs.dry_run }}'",
    );
  });

  it('behaviorally replays the takeover-command toggle across all four paths', () => {
    // Extract the toggle VERBATIM (drift fails the test) and replay it with
    // a PATH-stubbed gh that records writes: add+absent applies the label,
    // add+present posts the re-arm ack (the window reset) without touching
    // the label, remove+present removes it, remove+absent is an explicit
    // no-op, a skip-labeled add refuses, and a fork refuses — neither posts
    // a toggle.
    const toggle = workflow.match(
      /(if ! PR_INFO="\$\(gh pr view[\s\S]*?— nothing to do"\n {12}else\n[\s\S]*?gh api -X DELETE "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/labels\/[\s\S]*?\n {10}fi)/,
    )?.[1];
    expect(toggle).toBeTruthy();
    const runToggle = ({
      cmd,
      labels = [],
      fork = false,
      canModify = true,
      authorPerm = 'write',
      state = 'OPEN',
      base = 'main',
      author = 'fork-owner',
      postFails = '',
      deleteFails = '',
      cmdFrom = '',
      cmdFor = '',
      commentFails = '',
      commentFailTimes = '',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-toggle-'));
      try {
        const prJson = JSON.stringify({
          isCrossRepository: fork,
          maintainerCanModify: canModify,
          author: { login: author },
          state,
          baseRefName: base,
          labels: labels.map((name) => ({ name })),
        });
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            `if [[ "$1" == "api" && "$2" == */collaborators/*/permission ]]; then printf '%s' '${authorPerm}';`,
            `elif [[ "$1" == "pr" && "$2" == "view" ]]; then printf '%s' '${prJson}';`,
            // Label mutations are REST gh api calls (gh pr edit's
            // projectCards lookup errors on older gh builds); record them.
            // The TOGGLE_*_FAILS knobs make the matching call exit 1 with
            // the knob value on stderr (like a real gh HTTP error), pinning
            // the block's two failure policies instead of the stub
            // universally exiting 0.
            `elif [[ "$1" == "label" && "$2" == "create" ]]; then echo "LABEL-CREATE $*" >> '${join(dir, 'writes.log')}';`,
            `elif [[ "$1" == "api" ]]; then echo "API $*" >> '${join(dir, 'writes.log')}'; if [[ "$2" == "-X" && "$3" == "POST" && -n "\${TOGGLE_POST_FAILS:-}" ]]; then printf '%s' "\${TOGGLE_POST_FAILS}" >&2; exit 1; fi; if [[ "$2" == "-X" && "$3" == "DELETE" && -n "\${TOGGLE_DELETE_FAILS:-}" ]]; then printf '%s' "\${TOGGLE_DELETE_FAILS}" >&2; exit 1; fi; if [[ "$2" == "-X" && "$3" == "DELETE" ]]; then printf '%s' '[{"name":"Tracks HTTP 5xx flakes"}]'; fi`,
            `elif [[ "$1" == "pr" && "$2" == "comment" ]]; then echo "COMMENT-ATTEMPT" >> '${join(dir, 'writes.log')}'; if [[ -n "\${TOGGLE_COMMENT_FAILS:-}" ]]; then CF=0; if [[ -f '${join(dir, 'comment-fails')}' ]]; then CF="$(< '${join(dir, 'comment-fails')}')"; fi; if (( CF < \${TOGGLE_COMMENT_FAIL_TIMES:-1} )); then printf '%s' "$(( CF + 1 ))" > '${join(dir, 'comment-fails')}'; printf '%s' "\${TOGGLE_COMMENT_FAILS}" >&2; exit 1; fi; fi; echo "COMMENT $*" >> '${join(dir, 'writes.log')}';`,
            'fi',
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        writeFileSync(join(dir, 'writes.log'), '');
        const stdout = execFileSync(
          'bash',
          // -eo pipefail like the runner's bash default: the replay must
          // reproduce the step's failure semantics — the engage POST is
          // deliberately loud, and plain `bash -c` would swallow its exit
          // status.
          [
            '-eo',
            'pipefail',
            '-c',
            `sleep() { :; }\n${toggle.replace(/\n {10}/g, '\n')}\nprintf 'DONE'`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              CMD: cmd,
              PR: '7165',
              REPO: 'QwenLM/qwen-code',
              TAKEOVER_LABEL: 'autofix/takeover',
              SKIP_LABEL: 'autofix/skip',
              NEEDS_HUMAN_LABEL: 'autofix/needs-human',
              TAKEOVER_COMMAND: '@qwen-code /takeover',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              GITHUB_TOKEN: 'x',
              TOGGLE_POST_FAILS: postFails,
              TOGGLE_DELETE_FAILS: deleteFails,
              TOGGLE_COMMENT_FAILS: commentFails,
              TOGGLE_COMMENT_FAIL_TIMES: commentFailTimes,
              CMD_FROM: cmdFrom,
              CMD_FOR: cmdFor,
              CRITICAL_ONLY_AFTER_ROUND: '5',
            },
            encoding: 'utf8',
          },
        );
        return {
          done: stdout.endsWith('DONE'),
          log: stdout,
          writes: readFileSync(join(dir, 'writes.log'), 'utf8'),
        };
      } catch (error) {
        // A throwing replay must stay INSPECTABLE: the engage arm's whole
        // ordering claim (no public ack for an unlabeled PR) lives in what
        // was written BEFORE the failure, and the finally below deletes it.
        error.writes = existsSync(join(dir, 'writes.log'))
          ? readFileSync(join(dir, 'writes.log'), 'utf8')
          : '';
        error.log = error.stdout ?? '';
        throw error;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // add + absent → label applied AND the engage ack posted directly from
    // this job: the labeled event has been observed to not fire at all
    // (#7999, #8002), so the user-visible ack cannot depend on that
    // round-trip. In-repo PRs get no fork note.
    const addAbsent = runToggle({ cmd: 'add' });
    expect(addAbsent.writes).toContain(
      'API api -X POST repos/QwenLM/qwen-code/issues/7165/labels',
    );
    // Idempotent create precedes the POST: the REST add would otherwise
    // silently create a missing label with a random color.
    expect(addAbsent.writes).toContain('LABEL-CREATE label create');
    expect(addAbsent.writes.indexOf('LABEL-CREATE')).toBeLessThan(
      addAbsent.writes.indexOf('API api -X POST'),
    );
    expect(addAbsent.writes).toContain('labels[]=autofix/takeover');
    expect(addAbsent.writes).toContain('<!-- takeover-ack engaged -->');
    // …and the engage arm clears any stale escalation label (R2-27: the
    // removal must live in THIS branch, not just anywhere in the file).
    expect(addAbsent.writes).toContain('labels/autofix%2Fneeds-human');
    // R4-18: the loud takeover POST precedes the tolerant needs-human
    // DELETE — a transient POST failure then aborts the step before the
    // DELETE, keeping the paused PR visible (reversed order would drop the
    // escalation label even though the engagement never landed).
    expect(addAbsent.writes.indexOf('API api -X POST')).toBeLessThan(
      addAbsent.writes.indexOf('labels/autofix%2Fneeds-human'),
    );
    expect(addAbsent.writes).not.toContain('next scheduled scan');
    expect(addAbsent.writes).not.toContain('定时扫描');
    // add + present → re-arm ack, takeover label untouched — the only API
    // write is the stale needs-human cleanup (404-tolerant; this PR was
    // never paused). Pin the full DELETE line (method + encoded label) and
    // that it is the ONLY API write — a fragment match would let a refactor
    // swap the DELETE for a probe GET or add a stray label POST (R3-9).
    const rearm = runToggle({ cmd: 'add', labels: ['autofix/takeover'] });
    expect(rearm.writes).toContain('COMMENT');
    expect(rearm.writes).not.toContain('labels[]=autofix/takeover');
    expect(rearm.writes).not.toContain('labels/autofix%2Ftakeover');
    expect(rearm.writes).toContain(
      'API api -X DELETE repos/QwenLM/qwen-code/issues/7165/labels/autofix%2Fneeds-human',
    );
    expect(rearm.writes.match(/^API /gm) ?? []).toHaveLength(1);
    expect(rearm.log).toContain('re-armed');
    // The seed marker's WRITE side: a valid 'from N' appends the marker on
    // its own line after the untouched engage literal on BOTH ack paths, so
    // the seed reads see exactly what the parser captured.
    const seededEngage = runToggle({ cmd: 'add', cmdFrom: '3' });
    expect(seededEngage.writes).toContain(
      '<!-- takeover-ack engaged -->\n<!-- autofix-round-start 3 -->',
    );
    // Engage wording stays before-takeover (there it is true), and the
    // remainder arithmetic reads the harness's CRITICAL_ONLY_AFTER_ROUND=5.
    expect(seededEngage.writes).toContain(
      'the rounds this PR spent in review before takeover',
    );
    expect(seededEngage.writes).toContain(
      'engages after 2 more change-producing round(s) instead of a full fresh 5',
    );
    // A seeded RE-ARM must not contradict itself: the earlier rounds DO
    // count toward the cap (they are the seed), so the unseeded "previous
    // rounds no longer count" clause cannot ship next to the seed note, and
    // the note names rounds already spent on the PR, not pre-takeover
    // review (from 60 leaves zero remainder before the brake).
    const seededRearm = runToggle({
      cmd: 'add',
      labels: ['autofix/takeover'],
      cmdFrom: '60',
    });
    expect(seededRearm.writes).toContain(
      '<!-- takeover-ack engaged -->\n<!-- autofix-round-start 60 -->',
    );
    expect(seededRearm.writes).toContain(
      'earlier rounds count toward the cap only via this seed',
    );
    expect(seededRearm.writes).not.toContain(
      'previous rounds no longer count toward the cap',
    );
    expect(seededRearm.writes).toContain('rounds already spent on this PR');
    expect(seededRearm.writes).not.toContain(
      'the rounds this PR spent in review before takeover',
    );
    expect(seededRearm.writes).toContain(
      'engages after 0 more change-producing round(s) instead of a full fresh 5',
    );
    // The unseeded re-arm keeps the original fresh-window clause…
    expect(rearm.writes).toContain(
      'previous rounds no longer count toward the cap',
    );
    // …and no path emits a marker for the guard values: the explicit
    // no-seed spelling '0', empty, or a non-number.
    for (const from of ['', '0', 'abc']) {
      expect(runToggle({ cmd: 'add', cmdFrom: from }).writes).not.toContain(
        'autofix-round-start',
      );
    }
    // The BUDGET marker's WRITE side: a valid 'for N' appends its own marker
    // after the untouched engage literal on BOTH ack paths, and the copy
    // states the release-at-N contract so the maintainer is not surprised by
    // the label disappearing.
    const budgetedEngage = runToggle({ cmd: 'add', cmdFor: '2' });
    expect(budgetedEngage.writes).toContain(
      '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 2 -->',
    );
    expect(budgetedEngage.writes).toContain('Budget: 2 round(s)');
    expect(budgetedEngage.writes).toContain('the loop removes the');
    // The ack is one printf with twelve positional arguments, so a whole-body
    // toContain cannot see an EN/ZH argument swap: splitting at the details
    // summary makes each language assert its own sentence.
    const byLang = (text) => {
      const [en, zh = ''] = text.split('<summary>中文说明</summary>');
      return { en, zh };
    };
    const engageLangs = byLang(budgetedEngage.writes);
    expect(engageLangs.en).toContain('Budget: 2 round(s)');
    expect(engageLangs.en).not.toContain('本次托管预算');
    expect(engageLangs.zh).toContain('本次托管预算 2 轮');
    expect(engageLangs.zh).not.toContain('Budget: 2 round(s)');
    const budgetedRearm = runToggle({
      cmd: 'add',
      labels: ['autofix/takeover'],
      cmdFor: '3',
    });
    expect(budgetedRearm.writes).toContain(
      '<!-- takeover-ack engaged -->\n<!-- autofix-round-budget 3 -->',
    );
    // The re-arm copy is pinned per language too: it is a second printf with
    // its own argument order.
    const rearmLangs = byLang(budgetedRearm.writes);
    expect(rearmLangs.en).toContain('Budget: 3 round(s)');
    expect(rearmLangs.en).not.toContain('本次托管预算');
    expect(rearmLangs.zh).toContain('本次托管预算 3 轮');
    expect(rearmLangs.zh).not.toContain('Budget: 3 round(s)');
    // The two parameterized forms never co-emit, and the guard values emit
    // no marker at all — a stray marker would cap a window the maintainer
    // never bounded.
    expect(budgetedEngage.writes).not.toContain('autofix-round-start');
    expect(seededEngage.writes).not.toContain('autofix-round-budget');
    for (const n of ['', '0', 'abc']) {
      expect(runToggle({ cmd: 'add', cmdFor: n }).writes).not.toContain(
        'autofix-round-budget',
      );
    }
    // remove + present → label removed, through the URI-encoded path segment
    // (real jq runs in the substitution, so the %2F is the executed truth).
    const removePresent = runToggle({
      cmd: 'remove',
      labels: ['autofix/takeover'],
    });
    expect(removePresent.writes).toContain(
      'API api -X DELETE repos/QwenLM/qwen-code/issues/7165/labels/autofix%2Ftakeover',
    );
    // …and the stop arm clears the escalation label in the same breath
    // (R2-27): a stop on a paused PR must not leave needs-human behind.
    expect(removePresent.writes).toContain('labels/autofix%2Fneeds-human');
    // Release acks directly too — the exact mirror of the engage side: a
    // loud add next to a mute stop re-creates the lost-event ambiguity on
    // the release side (and fork/non-main releases have no other ack path
    // at all). Human-authored PR → the plain released variant.
    expect(removePresent.writes).toContain('<!-- takeover-ack released -->');
    expect(removePresent.writes).toContain('Takeover released');
    // Variant selection mirrors the ack job: bot-authored → standard
    // management continues; bot-authored + skip → fully opted out.
    const botRelease = runToggle({
      cmd: 'remove',
      labels: ['autofix/takeover'],
      author: 'qwen-code-dev-bot',
    });
    expect(botRelease.writes).toContain('STANDARD bot management continues');
    const botSkipRelease = runToggle({
      cmd: 'remove',
      labels: ['autofix/takeover', 'autofix/skip'],
      author: 'qwen-code-dev-bot',
    });
    expect(botSkipRelease.writes).toContain(
      'opts it out of standard bot management entirely',
    );
    // R7-6: the skip veto keeps needs-human on a skip-frozen release —
    // /takeover stop must NOT strip the only filterable escalation state
    // from a PR nothing manages.
    expect(botSkipRelease.writes).not.toContain('labels/autofix%2Fneeds-human');
    // remove + absent → explicit no-op, no writes at all.
    const removeAbsent = runToggle({ cmd: 'remove' });
    expect(removeAbsent.writes.trim()).toBe('');
    expect(removeAbsent.log).toContain('nothing to do');
    // skip present vetoes engagement — refusal comment, never a toggle.
    const skipBlocked = runToggle({ cmd: 'add', labels: ['autofix/skip'] });
    expect(skipBlocked.writes).toContain('COMMENT');
    expect(skipBlocked.writes).not.toContain('API');
    // Fork WITHOUT allow-edits refuses with the actionable ask, never
    // toggling; fork WITH allow-edits is fully manageable and toggles.
    const forkRefused = runToggle({ cmd: 'add', fork: true, canModify: false });
    expect(forkRefused.writes).toContain('COMMENT');
    expect(forkRefused.writes).not.toContain('API');
    const forkManaged = runToggle({ cmd: 'add', fork: true });
    expect(forkManaged.writes).toContain('labels[]=autofix/takeover');
    expect(forkManaged.writes).toContain('labels/autofix%2Fneeds-human');
    // Fork label events carry no secrets, so no other job could ever ack a
    // fork engage — the command's own ack is the ONLY one, and it sets the
    // expectation that the first round comes from the next scheduled scan.
    // Assert each language's note in ITS OWN half of the body: a mutation
    // swapping the EN/ZH printf args ships the Chinese sentence inside the
    // English paragraph (and vice versa) while a whole-body toContain
    // still passes.
    expect(forkManaged.writes).toContain('<!-- takeover-ack engaged -->');
    const [forkEn, forkZh] = forkManaged.writes.split(
      '<summary>中文说明</summary>',
    );
    expect(forkEn).toContain('next scheduled scan (usually within minutes)');
    expect(forkEn).not.toContain('定时扫描');
    expect(forkZh).toContain('通常几分钟内');
    expect(forkZh).not.toContain('next scheduled scan');
    // A below-write fork author would be a ghost engagement (label sticks,
    // nothing ever manages it) — the command refuses with the adoption ask.
    const forkGhost = runToggle({ cmd: 'add', fork: true, authorPerm: 'read' });
    expect(forkGhost.writes).toContain('COMMENT');
    expect(forkGhost.writes).not.toContain('API');
    expect(forkGhost.log).toContain('below write');
    // Release is NEVER blocked by engage-side fork requirements: stop on an
    // allow-edits-revoked fork still removes the label.
    const forkStop = runToggle({
      cmd: 'remove',
      fork: true,
      canModify: false,
      labels: ['autofix/takeover'],
    });
    expect(forkStop.writes).toContain(
      'API api -X DELETE repos/QwenLM/qwen-code/issues/7165/labels/autofix%2Ftakeover',
    );
    // Fork unlabeled events carry no secrets, so this is the ONLY possible
    // release ack for a fork — it must post here.
    expect(forkStop.writes).toContain('<!-- takeover-ack released -->');
    // A /takeover on a stacked PR refuses OUT LOUD (the silent drop made it
    // indistinguishable from a lost event) and never applies the label.
    const stacked = runToggle({ cmd: 'add', base: 'feat/base-pr' });
    expect(stacked.writes).toContain('<!-- takeover-ack base-refused -->');
    expect(stacked.writes).toContain('`feat/base-pr`');
    expect(stacked.writes).not.toContain('API');
    // …but a stop on a non-main PR PROCEEDS: removing a stuck label is
    // harmless and matches the latest intent (previously dropped, leaving a
    // manually-applied label with no command able to remove it).
    const stackedStop = runToggle({
      cmd: 'remove',
      base: 'feat/base-pr',
      labels: ['autofix/takeover'],
    });
    expect(stackedStop.writes).toContain(
      'API api -X DELETE repos/QwenLM/qwen-code/issues/7165/labels/autofix%2Ftakeover',
    );
    // A non-main release never reaches the ack job (route ignores it), so
    // the command's own ack is the only voice here too.
    expect(stackedStop.writes).toContain('<!-- takeover-ack released -->');
    // A closed PR still drops silently for both directions.
    const closed = runToggle({ cmd: 'add', state: 'CLOSED' });
    expect(closed.writes.trim()).toBe('');
    expect(closed.log).toContain('no longer an open PR');
    // Failure policies, pinned like the pr-self-report-label suite: the
    // engage POST is deliberately LOUD — under the runner's -e a failing
    // apply aborts the step BEFORE the engage ack, so no comment can claim
    // "engaged" for an unlabeled PR. The throw alone does not pin the
    // ORDER (an ack posted before a failing POST also throws) — the
    // captured writes must show no engage ack ever landed.
    let engageFailure;
    try {
      runToggle({ cmd: 'add', postFails: 'HTTP 500' });
    } catch (error) {
      engageFailure = error;
    }
    expect(engageFailure).toBeTruthy();
    expect(engageFailure.writes).not.toContain('takeover-ack engaged');
    // A TRANSIENT engage-ack failure retries once before the heal-path
    // warning: the seed marker's only copy lives in the failed body, and
    // the heal ack has no slot to recover it — the retry is the only thing
    // that keeps a 'from N' seed alive across a 5xx.
    const transientAckFailure = runToggle({
      cmd: 'add',
      cmdFrom: '12',
      commentFails: 'HTTP 502',
    });
    expect(transientAckFailure.done).toBe(true);
    expect(
      transientAckFailure.writes.match(/^COMMENT-ATTEMPT$/gm) ?? [],
    ).toHaveLength(2);
    expect(transientAckFailure.writes).toContain(
      '<!-- takeover-ack engaged -->\n<!-- autofix-round-start 12 -->',
    );
    expect(transientAckFailure.log).not.toContain('::warning::');
    // A TRANSIENT re-arm ack failure gets the same one-retry shape — the
    // seed marker's only copy rides in the re-arm body too, and nothing
    // heals a missing re-arm (the scan heals only engage-less PRs, and the
    // pre-existing engage ack suppresses the dedup), so a single 5xx must
    // not drop the window reset AND the seed. The fallback stays loud
    // (there is no heal path to warn-and-lean on): a double failure aborts
    // before the 're-armed' claim and the stale-escalation cleanup.
    const transientRearmFailure = runToggle({
      cmd: 'add',
      labels: ['autofix/takeover'],
      cmdFrom: '7',
      commentFails: 'HTTP 502',
    });
    expect(transientRearmFailure.done).toBe(true);
    expect(
      transientRearmFailure.writes.match(/^COMMENT-ATTEMPT$/gm) ?? [],
    ).toHaveLength(2);
    expect(transientRearmFailure.writes).toContain(
      '<!-- takeover-ack engaged -->\n<!-- autofix-round-start 7 -->',
    );
    expect(transientRearmFailure.log).toContain('re-armed');
    expect(transientRearmFailure.log).not.toContain('::error::');
    // …but a DOUBLE re-arm ack failure must abort instead: nothing heals a
    // missing re-arm (the scan heals only engage-less PRs, and the
    // pre-existing engage ack suppresses the dedup), so the 're-armed'
    // claim and the stale-escalation cleanup must never follow a window
    // reset that never landed. The stub's fail-once guard above can never
    // reach this arm — TOGGLE_COMMENT_FAIL_TIMES=2 makes both POSTs fail.
    let rearmDoubleFailure;
    try {
      runToggle({
        cmd: 'add',
        labels: ['autofix/takeover'],
        cmdFrom: '7',
        commentFails: 'HTTP 502',
        commentFailTimes: 2,
      });
    } catch (error) {
      rearmDoubleFailure = error;
    }
    expect(rearmDoubleFailure).toBeTruthy();
    expect(
      rearmDoubleFailure.writes.match(/^COMMENT-ATTEMPT$/gm) ?? [],
    ).toHaveLength(2);
    expect(rearmDoubleFailure.writes).not.toContain('takeover-ack engaged');
    expect(rearmDoubleFailure.writes).not.toContain(
      'labels/autofix%2Fneeds-human',
    );
    expect(rearmDoubleFailure.log).toContain('::error::');
    expect(rearmDoubleFailure.log).not.toContain('re-armed');
    // The release DELETE tolerates the 404 race (a concurrent removal
    // already reached the end state): the release ack still posts, no
    // warning.
    const releaseRace = runToggle({
      cmd: 'remove',
      labels: ['autofix/takeover'],
      deleteFails: 'HTTP 404: Not Found',
    });
    expect(releaseRace.writes).toContain(
      'API api -X DELETE repos/QwenLM/qwen-code/issues/7165/labels/autofix%2Ftakeover',
    );
    expect(releaseRace.writes).toContain('takeover-ack released');
    expect(releaseRace.log).not.toContain('::warning::');
    // R9-3: pin BOTH echo arms — a swap ships a lying log in either
    // direction while the separate ::warning:: line keeps the old pins
    // green.
    expect(releaseRace.log).toContain('removed autofix/takeover');
    expect(releaseRace.log).not.toContain('removal did not land');
    // R5-1: a 404 counts as landed, so the needs-human cleanup still runs…
    expect(releaseRace.writes).toContain('labels/autofix%2Fneeds-human');
    // Any other DELETE failure keeps the label ON — the ack must say the
    // release did NOT land (a 'released' marker would record a release
    // that never happened: no unlabeled event fires, nothing retries, no
    // human re-issues the command) and the loud warning keeps the failure
    // diagnosable in the log.
    const releaseFailed = runToggle({
      cmd: 'remove',
      labels: ['autofix/takeover'],
      deleteFails: 'HTTP 500',
    });
    expect(releaseFailed.writes).toContain('takeover-ack release-failed');
    expect(releaseFailed.writes).toContain('release did not land');
    expect(releaseFailed.writes).not.toContain('takeover-ack released');
    expect(releaseFailed.log).toContain('::warning::');
    expect(releaseFailed.log).toContain('removal failed');
    expect(releaseFailed.log).toContain('HTTP 500');
    expect(releaseFailed.log).toContain('removal did not land');
    expect(releaseFailed.log).not.toContain('removed autofix/takeover from');
    // R5-1: …but a failed takeover release keeps needs-human — landed vs
    // not-landed is keyed on the DELETE's EXIT STATUS (404 counts as
    // landed; any other non-zero does not — R6-1's transport failures and
    // R6-19's "HTTP "-bearing success bodies both mislead a text sniff),
    // and the stub's success body carries a label name containing "HTTP "
    // to model the real remaining-labels API contract.
    expect(releaseFailed.writes).not.toContain('labels/autofix%2Fneeds-human');
    expect(releaseFailed.log).toContain('release did not land');
    // R6-9: a transport-level failure carries no "HTTP " token anywhere —
    // the exit-status derivation still classifies it as not-landed (the
    // class the old text sniff missed, R6-1).
    const releaseTransportFailed = runToggle({
      cmd: 'remove',
      labels: ['autofix/takeover'],
      deleteFails: 'gh: dial tcp 140.82.121.4:443: connect: connection refused',
    });
    expect(releaseTransportFailed.writes).toContain(
      'takeover-ack release-failed',
    );
    expect(releaseTransportFailed.writes).not.toContain(
      'takeover-ack released',
    );
    expect(releaseTransportFailed.writes).not.toContain(
      'labels/autofix%2Fneeds-human',
    );
    expect(releaseTransportFailed.log).toContain('release did not land');
    // R10-1: the tolerance matches the EXACT "HTTP 404" token, never a bare
    // 404 substring — a transport failure embeds the request URL, so a
    // 404-bearing PR number in the path (modeled here on #4041) must
    // classify as not-landed, not as the already-off case.
    const releaseUrlFourOhFour = runToggle({
      cmd: 'remove',
      labels: ['autofix/takeover'],
      deleteFails:
        'gh: Delete "https://api.github.com/repos/QwenLM/qwen-code/issues/4041/labels/autofix%2Ftakeover": dial tcp 140.82.121.4:443: connect: connection refused',
    });
    expect(releaseUrlFourOhFour.writes).toContain(
      'takeover-ack release-failed',
    );
    expect(releaseUrlFourOhFour.writes).not.toContain('takeover-ack released');
    expect(releaseUrlFourOhFour.writes).not.toContain(
      'labels/autofix%2Fneeds-human',
    );
    expect(releaseUrlFourOhFour.log).toContain('release did not land');
    // Both ack posts keep their non-fatal fallback: under bash -e a failed
    // gh pr comment would otherwise abort the step RED after the label was
    // already toggled — a worse signal than the silence being fixed. A
    // mutation to `|| true` must not survive either: the warning is what
    // makes the failure diagnosable.
    expect(workflow).toContain(
      `engage ack comment failed on #\${PR}; the scan's first-pickup ack heals it`,
    );
    expect(workflow).toContain('release ack comment failed on #${PR}');
  });

  it('behaviorally resets round counting at the latest takeover engage ack', () => {
    // The round "counter" is DERIVED from eval-marker comments, keyed by
    // window: each marker records the window key it was produced under
    // (win=…, legacy markers count as 'none'), the current key is the
    // latest '<!-- takeover-ack engaged -->' comment's created_at, and only
    // current-window markers count toward the cap. Key equality (not
    // timestamps) is what makes a re-arm race-proof: an in-flight job's
    // late marker carries the OLD key and can never re-cap the fresh
    // window. The WATERMARK stays global. Extract the scan's
    // MARKERS/REARM_KEY/ROUND trio VERBATIM and replay it.
    const trio = reviewScanJob.match(
      /(MARKERS="\$\(jq -c[\s\S]*?ROUND="\$\(jq -r --arg key "\$\{REARM_KEY\}"[^\n]*)/,
    )?.[1];
    expect(trio).toBeTruthy();
    const roundOf = (comments) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-rearm-'));
      try {
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(comments));
        const out = execFileSync(
          'bash',
          [
            '-c',
            `WORKDIR='${dir}'\n${trio.replace(/\n {12}/g, '\n')}\nprintf '\\n%s %s' "$ROUND" "$EVAL_WM"`,
          ],
          {
            env: { ...process.env, AUTOFIX_BOT: 'qwen-code-dev-bot' },
            encoding: 'utf8',
          },
        );
        const [round, wm] = out.split('\n').at(-1).split(' ');
        return { round, wm };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const marker = (round, ts, win) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: '2026-07-18T09:00:00Z',
      body: `<!-- autofix-eval ts=${ts} acted=true round=${round}${win ? ` win=${win}` : ''} -->`,
    });
    const engageAck = (at) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: at,
      body: '🤝 … <!-- takeover-ack engaged -->',
    });
    const W = '2026-07-18T08:00:00Z';
    const K1 = '2026-07-18T10:00:00Z';
    // No ack → the 'none' window: legacy markers count (strict lifetime).
    expect(roundOf([marker(5, W)]).round).toBe('5');
    // Ack after a capped legacy marker → fresh window, round 0 — but the
    // watermark still carries the old evaluation (never replay feedback).
    const reset = roundOf([marker(5, W), engageAck(K1)]);
    expect(reset.round).toBe('0');
    expect(reset.wm).toBe(W);
    // Rounds produced UNDER the new key count from 1 again.
    expect(
      roundOf([
        marker(5, W),
        engageAck(K1),
        marker(1, '2026-07-18T11:00:00Z', K1),
      ]).round,
    ).toBe('1');
    // The race the key model closes: an in-flight OLD-window job's marker
    // lands AFTER the ack — timestamp windowing would instantly re-cap the
    // fresh window; key equality keeps the count at 0.
    expect(roundOf([engageAck(K1), marker(50, W)]).round).toBe('0');
    // The LATEST ack wins: a second re-arm opens the window again.
    expect(
      roundOf([
        marker(5, W),
        engageAck(K1),
        marker(50, '2026-07-18T11:00:00Z', K1),
        engageAck('2026-07-18T12:00:00Z'),
      ]).round,
    ).toBe('0');
    // A TERMINAL handoff's sentinel ts is a flag, not an evaluation time:
    // it must never become the watermark, or a re-arm after a terminal
    // handoff would filter all future feedback forever.
    const terminal = roundOf([
      marker(5, '9999-12-31T23:59:59Z'),
      engageAck(K1),
    ]);
    expect(terminal.round).toBe('0');
    expect(terminal.wm).not.toBe('9999-12-31T23:59:59Z');
    // The command job posts the re-arm ack when the label is already
    // present, and the prepare-side live counting is keyed identically.
    expect(workflow).toContain('re-armed ${TAKEOVER_LABEL} window');
    expect(prepareBranchAndFeedbackStep).toContain('LIVE_REARM_KEY');
  });

  it('behaviorally seeds the round counter from the window anchor and only from it', () => {
    // '@qwen-code /takeover from N' rides as its OWN marker on the engage
    // ack, never as a field inside '<!-- takeover-ack engaged -->' — that
    // literal is matched with jq contains(), closing '-->' included, at four
    // sites here and three in qwen-fleet-shepherd.yml, and a field would
    // silently break all seven. Replay the scan's real trio to prove the
    // marker survives alongside the untouched ack, and that the seed is
    // scoped exactly like the window key it is read from.
    const trio = reviewScanJob.match(
      /(MARKERS="\$\(jq -c[\s\S]*?ROUND="\$\(jq -r --arg key "\$\{REARM_KEY\}"[^\n]*)/,
    )?.[1];
    expect(trio).toBeTruthy();
    const BOT = 'qwen-code-dev-bot';
    const roundOf = (comments) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-seed-'));
      try {
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(comments));
        return execFileSync(
          'bash',
          [
            '-c',
            `set -uo pipefail\nWORKDIR='${dir}'\n${trio.replace(/\n {12}/g, '\n')}\nprintf '\\n%s' "$ROUND"`,
          ],
          {
            // EFF_MAX_ROUNDS is SET so both clamp branches execute in the
            // fixtures below; PR is the clamp echo's only other expansion
            // under set -u.
            env: {
              ...process.env,
              AUTOFIX_BOT: BOT,
              EFF_MAX_ROUNDS: '10',
              PR: '1',
            },
            encoding: 'utf8',
          },
        )
          .split('\n')
          .at(-1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const ack = (at, seed) => ({
      user: { login: BOT },
      created_at: at,
      body: `🤝 …\n<!-- takeover-ack engaged -->${seed === undefined ? '' : `\n<!-- autofix-round-start ${seed} -->`}`,
    });
    const evalMarker = (at, round, win) => ({
      user: { login: BOT },
      created_at: at,
      body: `<!-- autofix-eval ts=${at} acted=true round=${round} win=${win} -->`,
    });
    const K1 = '2026-08-03T00:00:00Z';
    const K0 = '2026-08-01T00:00:00Z';
    // The whole point: a PR taken over at round 3 starts there, so with
    // CRITICAL_ONLY_AFTER_ROUND=5 the brake is two managed rounds away
    // instead of five.
    expect(roundOf([ack(K1, 3)])).toBe('3');
    // Last marker wins: a hand-written marker prepended by an edit loses to
    // the workflow's own final-line marker (GitHub edits preserve user.login
    // and created_at, so the edited ack still passes both filter halves).
    expect(
      roundOf([
        {
          user: { login: BOT },
          created_at: K1,
          body: 'edited <!-- autofix-round-start 99 -->\n<!-- takeover-ack engaged -->\n<!-- autofix-round-start 3 -->',
        },
      ]),
    ).toBe('3');
    // Real markers outrank the seed as soon as one exists — the seed is a
    // FLOOR for an empty window, not an offset added to every round.
    expect(
      roundOf([ack(K1, 3), evalMarker('2026-08-04T00:00:00Z', 4, K1)]),
    ).toBe('4');
    // Window scoping, in both directions. A superseded window's seed cannot
    // leak forward…
    expect(roundOf([ack(K0, 7), ack(K1, 3)])).toBe('3');
    // …and a bare re-arm (no marker) drops the seed to 0, which is what
    // per-window scoping MEANS: re-arming a late-stage PR reopens the
    // suggestion valve unless the number is supplied again.
    expect(roundOf([ack(K0, 7), ack(K1)])).toBe('0');
    // Unseeded acks behave exactly as before this feature existed.
    expect(roundOf([ack(K1)])).toBe('0');
    expect(roundOf([])).toBe('0');
    // Trust boundary: the seed is read from the bot-authored comment whose
    // created_at IS the window key. Both halves of that predicate carry
    // weight, so both are exercised against a payload that would otherwise
    // park the PR at its round cap. The stranger here posts AT the window
    // key — GitHub stamps created_at to the second, so a comment landing in
    // the same second as the engage ack is a real collision and the author
    // filter is the only thing that rejects it. (Dating the impostor
    // anywhere else tests the key check twice and the author check not at
    // all: with the author filter deleted such a case still passes.)
    expect(
      roundOf([
        ack(K1),
        {
          user: { login: 'mallory' },
          created_at: K1,
          body: 'lgtm <!-- autofix-round-start 99 -->',
        },
      ]),
    ).toBe('0');
    expect(
      roundOf([
        ack(K1),
        {
          user: { login: BOT },
          created_at: '2026-08-05T00:00:00Z',
          body: 'report <!-- autofix-round-start 99 -->',
        },
      ]),
    ).toBe('0');
    // Shape gate: the marker reader takes 1-2 digits, so a longer number is
    // not silently truncated to its first two digits.
    expect(roundOf([ack(K1, 100)])).toBe('0');
    // Read-site clamp (cap 10 from the harness env): a seed at or past the
    // cap lands strictly below it…
    expect(roundOf([ack(K1, 15)])).toBe('9');
    // …and a seed just under the cap passes through unclamped. Same value
    // out, different path — together they pin both clamp branches against
    // deletion and against a -ge→-le flip (which would clamp every seeded
    // window to cap−1).
    expect(roundOf([ack(K1, 9)])).toBe('9');
    // The ack literal the other seven read sites match must survive verbatim
    // next to the seed marker.
    expect(ack(K1, 3).body).toContain('<!-- takeover-ack engaged -->');
  });

  it('behaviorally validates forced targets against author, takeover, and skip', () => {
    // Extract the forced-PR classifier VERBATIM and replay it: the bot's
    // own PRs pass; a human PR passes only with the takeover label; skip
    // vetoes even a takeover-labeled PR; closed PRs never pass. A fork PR
    // passes the structural predicate only with maintainer edits allowed — the
    // live write+ author gate is a shell step below (asserted separately),
    // mirroring the scheduled scan's per-candidate fork admission.
    const classifier = reviewScanJob.match(
      /(forced_admission_reason\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    expect(classifier).toBeTruthy();
    const reason = (meta) =>
      execFileSync(
        'bash',
        [
          '-c',
          `${classifier.replace(/\n {10}/g, '\n')}\nforced_admission_reason`,
        ],
        {
          encoding: 'utf8',
          input: JSON.stringify(meta),
          env: {
            ...process.env,
            AUTOFIX_BOT: 'qwen-code-dev-bot',
            TAKEOVER_LABEL: 'autofix/takeover',
            SKIP_LABEL: 'autofix/skip',
          },
        },
      ).trim();
    const meta = (author, labels = [], extra = {}) => ({
      state: 'OPEN',
      author: { login: author },
      isCrossRepository: false,
      baseRefName: 'main',
      labels: labels.map((name) => ({ name })),
      ...extra,
    });
    expect(reason(meta('qwen-code-dev-bot'))).toBe('eligible');
    expect(reason(meta('human', ['autofix/takeover']))).toBe('eligible');
    expect(reason(meta('human'))).toBe('unmanaged_author');
    expect(reason(meta('human', ['autofix/takeover', 'autofix/skip']))).toBe(
      'skip_label',
    );
    expect(reason(meta('qwen-code-dev-bot', ['autofix/skip']))).toBe(
      'skip_label',
    );
    expect(
      reason(meta('human', ['autofix/takeover'], { state: 'CLOSED' })),
    ).toBe('not_open');
    expect(
      reason(meta('human', ['autofix/takeover'], { baseRefName: 'next' })),
    ).toBe('wrong_base');
    // Fork PRs: admitted structurally only when maintainer edits are allowed
    // (the bot's own fork or a takeover-labelled fork). The live write+ author
    // check is the shell gate asserted below; without allow-edits a fork still
    // fails closed here.
    expect(
      reason(
        meta('human', ['autofix/takeover'], {
          isCrossRepository: true,
          maintainerCanModify: true,
        }),
      ),
    ).toBe('eligible');
    expect(
      reason(
        meta('qwen-code-dev-bot', [], {
          isCrossRepository: true,
          maintainerCanModify: true,
        }),
      ),
    ).toBe('eligible');
    expect(
      reason(meta('human', ['autofix/takeover'], { isCrossRepository: true })),
    ).toBe('maintainer_edits_disabled');
    // A missing isCrossRepository fails CLOSED. This case is why the
    // predicate reads `.isCrossRepository == false`: jq's // treats false as
    // empty, so the previous `(.isCrossRepository // true) | not` was false
    // for EVERY input and silently green-no-op'd all forced dispatches.
    const missing = meta('qwen-code-dev-bot');
    delete missing.isCrossRepository;
    expect(reason(missing)).toBe('cross_repo_state_missing');
    expect(reviewScanJob).toContain('.isCrossRepository == false');
    expect(reviewScanJob).not.toContain('(.isCrossRepository // true) | not');
    // The forced path queries maintainerCanModify and re-checks a fork author's
    // live permission exactly like the scheduled scan's per-candidate gate, so
    // a fork the route admitted in real time is not silently discarded here.
    expect(reviewScanJob).toContain(
      '--json number,state,author,headRefName,isCrossRepository,baseRefName,labels,maintainerCanModify',
    );
    expect(reviewScanJob).toContain('forced fork PR #${FORCED_PR} admitted');
    expect(reviewScanJob).toContain(
      'gh api "repos/${REPO}/collaborators/${login}/permission"',
    );
  });

  it('recovers transient forced-target reads and reports terminal takeover blocks', () => {
    const readMeta = reviewScanJob.match(
      /(read_forced_pr_meta\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const readPermission = reviewScanJob.match(
      /(read_live_permission\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const reportBlocked = reviewScanJob.match(
      /(report_forced_takeover_blocked\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    expect(readMeta).toBeTruthy();
    expect(readPermission).toBeTruthy();
    expect(reportBlocked).toBeTruthy();

    const runReader = (reader, command, successOutput) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-admission-'));
      try {
        writeFileSync(
          join(dir, 'gh'),
          `#!/bin/bash\ncount_file='${dir}/count'\ncount=0\n[[ -f "$count_file" ]] && count="$(cat "$count_file")"\ncount=$((count + 1))\nprintf '%s' "$count" > "$count_file"\nif [[ "$count" -eq 1 ]]; then exit 1; fi\nprintf '%s' '${successOutput}'\n`,
        );
        chmodSync(join(dir, 'gh'), 0o755);
        const result = spawnSync(
          'bash',
          [
            '-c',
            // Production shell options (defaults.run.shell: bash → `bash
            // --noprofile --norc -eo pipefail`), with the call made through
            // `|| exit $?` so errexit is suspended inside the helper exactly
            // as the `if !` call sites suspend it.
            [
              'set -eo pipefail',
              'sleep() { :; }',
              reader.replace(/\n {10}/g, '\n'),
              `${command} || exit $?`,
            ].join('\n'),
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              FORCED_PR: '8320',
            },
            encoding: 'utf8',
          },
        );
        return result;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const meta = JSON.stringify({
      number: 8320,
      state: 'OPEN',
      author: { login: 'qqqys' },
      headRefName: 'topic',
      baseRefName: 'main',
      isCrossRepository: true,
      labels: [{ name: 'autofix/takeover' }],
      maintainerCanModify: true,
    });
    const metaResult = runReader(readMeta, 'read_forced_pr_meta', meta);
    expect(metaResult.status).toBe(0);
    expect(metaResult.stdout).toBe(meta);
    const permissionResult = runReader(
      readPermission,
      'read_live_permission qqqys',
      'write',
    );
    expect(permissionResult.status).toBe(0);
    expect(permissionResult.stdout).toBe('write');

    const failingDir = mkdtempSync(join(tmpdir(), 'autofix-admission-fail-'));
    try {
      writeFileSync(join(failingDir, 'gh'), '#!/bin/bash\nexit 1\n');
      chmodSync(join(failingDir, 'gh'), 0o755);
      const failedPermission = spawnSync(
        'bash',
        [
          '-c',
          [
            'set -eo pipefail',
            'sleep() { :; }',
            readPermission.replace(/\n {10}/g, '\n'),
            'read_live_permission qqqys || exit $?',
          ].join('\n'),
        ],
        {
          env: {
            ...process.env,
            PATH: `${failingDir}:${process.env.PATH}`,
            REPO: 'QwenLM/qwen-code',
          },
          encoding: 'utf8',
        },
      );
      expect(failedPermission.status).toBe(1);
      expect(failedPermission.stderr).toContain('(attempt 3/3)');

      const failedMeta = spawnSync(
        'bash',
        [
          '-c',
          [
            'set -eo pipefail',
            'sleep() { :; }',
            readMeta.replace(/\n {10}/g, '\n'),
            'read_forced_pr_meta || exit $?',
          ].join('\n'),
        ],
        {
          env: {
            ...process.env,
            PATH: `${failingDir}:${process.env.PATH}`,
            REPO: 'QwenLM/qwen-code',
            FORCED_PR: '8320',
          },
          encoding: 'utf8',
        },
      );
      expect(failedMeta.status).toBe(1);
      expect(failedMeta.stderr).toContain('(attempt 3/3)');
    } finally {
      rmSync(failingDir, { recursive: true, force: true });
    }

    const reporterDir = mkdtempSync(join(tmpdir(), 'autofix-reporter-'));
    try {
      const callsFile = join(reporterDir, 'calls');
      writeFileSync(
        join(reporterDir, 'gh'),
        `#!/bin/bash
printf '%q ' "$@" >> '${callsFile}'
printf '\n' >> '${callsFile}'
if [[ "$1 $2" == 'api user' ]]; then
  if [[ "\${FAIL_ACTOR_ONCE:-false}" == 'true' && ! -f '${reporterDir}/actor-failed' ]]; then
    printf '1' > '${reporterDir}/actor-failed'
    exit 1
  fi
  printf '%s' "\${STUB_ACTOR:-qwen-code-dev-bot}"
  exit 0
fi
if [[ "$1 $2" == 'api repos/QwenLM/qwen-code/issues/8320/comments' ]]; then
  # CONNECTION-level failure: nothing on stdout at all. This is the shape that
  # needs pipefail — a downstream \`jq -rs\` reads empty input, prints nothing
  # and exits 0, so without it the caller cannot tell this from success.
  if [[ "\${FAIL_STATUS_LOOKUP:-false}" == 'true' ]]; then
    printf 'gh: Server Error (HTTP 502)\\n' >&2
    exit 1
  fi
  # HTTP-level failure: gh puts the error BODY on stdout, so jq chokes on it
  # and fails on its own. This path never depended on pipefail; pinned so the
  # two halves stay distinguishable.
  if [[ "\${FAIL_STATUS_LOOKUP_HTTP:-false}" == 'true' ]]; then
    printf '%s' '{"message":"Server Error"}'
    printf 'gh: Server Error (HTTP 502)\\n' >&2
    exit 1
  fi
  [[ "\${NO_STATUS_MARKER:-false}" == 'true' ]] && { printf '%s' '[]'; exit 0; }
  # A realistic page: gh emits the comment objects, not bare ids, and a
  # deleted-body comment really does arrive as "body": null.
  printf '%s' "\${STATUS_PAGE}"
  exit 0
fi
if [[ "$1 $2 $3" == 'api --method PATCH' ]]; then
  if [[ "\${FAIL_PATCH_ONCE:-false}" == 'true' && ! -f '${reporterDir}/patch-failed' ]]; then
    printf '1' > '${reporterDir}/patch-failed'
    exit 1
  fi
  exit 0
fi
if [[ "$1 $2" == 'pr comment' ]]; then
  if [[ "\${FAIL_COMMENT_ONCE:-false}" == 'true' && ! -f '${reporterDir}/comment-failed' ]]; then
    printf '1' > '${reporterDir}/comment-failed'
    exit 1
  fi
  exit 0
fi
exit 1
`,
      );
      chmodSync(join(reporterDir, 'gh'), 0o755);
      // One page carrying a null-bodied comment alongside the real status
      // comment: the shape the production filter must survive.
      const statusPage = JSON.stringify([
        { id: 1, user: { login: 'qwen-code-dev-bot' }, body: null },
        { id: 2, user: { login: 'wenshao' }, body: 'looks good' },
        {
          id: 123,
          user: { login: 'qwen-code-dev-bot' },
          body: '<!-- autofix-status -->\n\n🔄 working',
        },
      ]);
      const runReporter = (
        extraEnv = {},
        reason = 'permission_lookup_failed',
        shellOpts = 'set -eo pipefail',
      ) =>
        spawnSync(
          'bash',
          [
            '-c',
            // Production runs this block under `bash --noprofile --norc -eo
            // pipefail` (defaults.run.shell: bash, pinned below), and every
            // call site is an `if !` / `||` context, which suspends errexit
            // inside the call. Reproduce BOTH halves: the harness sets -eo
            // pipefail and calls the function through `|| exit $?`, exactly as
            // the gate does. `shellOpts` is overridable so one case can drop
            // the ambient pipefail and prove the helper carries its own.
            [
              shellOpts,
              'sleep() { :; }',
              reportBlocked.replace(/\n {10}/g, '\n'),
              `report_forced_takeover_blocked ${reason} || exit $?`,
            ].join('\n'),
          ],
          {
            env: {
              ...process.env,
              PATH: `${reporterDir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              FORCED_PR: '8320',
              DRY_RUN: 'false',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              TAKEOVER_LABEL: 'autofix/takeover',
              GITHUB_RUN_ID: '30778039590',
              GITHUB_SERVER_URL: 'https://ghes.example.com',
              STATUS_PAGE: statusPage,
              META: meta,
              ...extraEnv,
            },
            encoding: 'utf8',
          },
        );
      const reporter = runReporter();
      expect({ status: reporter.status, stderr: reporter.stderr }).toEqual({
        status: 0,
        stderr: '',
      });
      const calls = readFileSync(callsFile, 'utf8');
      // Picking 123 out of a page whose FIRST bot comment has `body: null` is
      // the whole point: without the `// ""` guard jq aborts the program
      // (rc=5), gh exits non-zero, all three attempts fail, and the run reds
      // out without ever posting the blocked status it exists to post.
      expect(calls).toContain('repos/QwenLM/qwen-code/issues/comments/123');
      expect(calls).toContain('autofix-status');
      expect(calls).toContain('AutoFix blocked');
      expect(calls).toContain('permission_lookup_failed');
      expect(calls).toContain('A later scheduled scan will retry');
      // The run link resolves from GITHUB_SERVER_URL like every other status
      // writer; a hardcoded github.com is the one broken link on GHES.
      expect(calls).toContain(
        'https://ghes.example.com/QwenLM/qwen-code/actions/runs/30778039590',
      );
      expect(calls).not.toContain('https://github.com/QwenLM');

      writeFileSync(callsFile, '');
      const transientActorReporter = runReporter({ FAIL_ACTOR_ONCE: 'true' });
      expect(transientActorReporter.status).toBe(0);
      expect(readFileSync(callsFile, 'utf8').match(/api user/g)).toHaveLength(
        2,
      );

      writeFileSync(callsFile, '');
      const transientPatchReporter = runReporter({ FAIL_PATCH_ONCE: 'true' });
      expect(transientPatchReporter.status).toBe(0);
      expect(
        readFileSync(callsFile, 'utf8').match(/api --method PATCH/g),
      ).toHaveLength(2);

      writeFileSync(callsFile, '');
      const transientCommentReporter = runReporter({
        NO_STATUS_MARKER: 'true',
        FAIL_COMMENT_ONCE: 'true',
      });
      expect(transientCommentReporter.status).toBe(0);
      expect(readFileSync(callsFile, 'utf8').match(/pr comment/g)).toHaveLength(
        2,
      );

      writeFileSync(callsFile, '');
      const maintainerEditsReporter = runReporter(
        {},
        'maintainer_edits_disabled',
      );
      expect(maintainerEditsReporter.status).toBe(0);
      const maintainerEditsCalls = readFileSync(callsFile, 'utf8');
      expect(maintainerEditsCalls).toContain(
        'Re-enable maintainer edits on the fork PR to resume takeover',
      );
      expect(maintainerEditsCalls).not.toContain(
        'A later scheduled scan will retry',
      );

      writeFileSync(callsFile, '');
      const authorPermissionReporter = runReporter(
        {},
        'author_permission_read',
      );
      expect(authorPermissionReporter.status).toBe(0);
      const authorPermissionCalls = readFileSync(callsFile, 'utf8');
      expect(authorPermissionCalls).toContain(
        'Grant the fork author write access',
      );
      expect(authorPermissionCalls).toContain(
        'remove the autofix/takeover label',
      );
      expect(authorPermissionCalls).not.toContain(
        'A later scheduled scan will retry',
      );

      writeFileSync(callsFile, '');
      const botManagedMeta = JSON.stringify({
        ...JSON.parse(meta),
        author: { login: 'qwen-code-dev-bot' },
        labels: [],
      });
      const botManagedReporter = runReporter(
        { META: botManagedMeta },
        'maintainer_edits_disabled',
      );
      expect(botManagedReporter.status).toBe(0);
      expect(readFileSync(callsFile, 'utf8')).toContain('AutoFix blocked');

      writeFileSync(callsFile, '');
      const failedReporter = runReporter({ FAIL_STATUS_LOOKUP: 'true' });
      expect(failedReporter.status).toBe(1);
      // Warnings go to stderr like the two reader helpers, so the reporter is
      // safe to wrap in $( ) and its warnings never pollute a captured value.
      expect(failedReporter.stdout).toBe('');
      expect(failedReporter.stderr).toContain('(attempt 3/3)');
      expect(failedReporter.stderr).toContain(
        'Failed to read takeover status comments',
      );
      // gh's own diagnosis rides along instead of going to /dev/null — the
      // rule this same block states for read_live_permission.
      expect(failedReporter.stderr).toContain('HTTP 502');
      // Nothing was read, so nothing may be written: a "post a new one" here
      // would be the duplicate ⛔ comment beside the stale ✅ one.
      expect(readFileSync(callsFile, 'utf8')).not.toContain('AutoFix blocked');

      // Same connection-level failure with the ambient pipefail REMOVED. The
      // status read is the one `if` in this helper that tests a PIPELINE, and
      // `jq -rs` turns gh's empty stdout into a silent exit 0 — so without a
      // local `set -o pipefail` the loop breaks on attempt 1, status_lookup_ok
      // goes true on nothing read, and the empty id routes the writer to the
      // "no status comment yet" branch: a DUPLICATE blocked comment, run green
      // at exit 0. defaults.run.shell (pinned below) makes production pipefail
      // today; this case is what keeps the helper correct without it.
      writeFileSync(callsFile, '');
      const failedNoPipefail = runReporter(
        { FAIL_STATUS_LOOKUP: 'true' },
        'permission_lookup_failed',
        'set -e',
      );
      expect(failedNoPipefail.status).toBe(1);
      expect(failedNoPipefail.stderr).toContain('(attempt 3/3)');
      expect(failedNoPipefail.stderr).toContain(
        'Failed to read takeover status comments',
      );
      const noPipefailCalls = readFileSync(callsFile, 'utf8');
      expect(noPipefailCalls.match(/issues\/8320\/comments/g)).toHaveLength(3);
      expect(noPipefailCalls).not.toContain('AutoFix blocked');

      // The HTTP-status half of the same failure, also without ambient
      // pipefail: gh writes the error body to stdout, jq chokes on it and
      // fails by itself. This path was already correct — pinned so a future
      // "simplification" cannot conclude the pipefail above is what carries it
      // and drop it.
      writeFileSync(callsFile, '');
      const failedHttpNoPipefail = runReporter(
        { FAIL_STATUS_LOOKUP_HTTP: 'true' },
        'permission_lookup_failed',
        'set -e',
      );
      expect(failedHttpNoPipefail.status).toBe(1);
      expect(failedHttpNoPipefail.stderr).toContain('(attempt 3/3)');
      expect(
        readFileSync(callsFile, 'utf8').match(/issues\/8320\/comments/g),
      ).toHaveLength(3);

      // 'The PAT is not the bot' is the riskiest new branch and had no
      // coverage in either direction. It is still a hard stop (return 1), so
      // the mismatch cannot be mistaken for a delivered status comment.
      writeFileSync(callsFile, '');
      const wrongActorReporter = runReporter({ STUB_ACTOR: 'some-human' });
      expect(wrongActorReporter.status).toBe(1);
      expect(wrongActorReporter.stderr).toContain(
        "PAT authenticates as 'some-human'",
      );
      expect(readFileSync(callsFile, 'utf8')).not.toContain('AutoFix blocked');
    } finally {
      rmSync(reporterDir, { recursive: true, force: true });
    }

    expect(
      reviewScanJob.match(
        /report_forced_takeover_blocked "\$\{ADMISSION_REASON\}"/g,
      ),
    ).toHaveLength(2);
    expect(reviewScanJob).toContain('metadata_fetch_failed');
    expect(reviewScanJob).toContain('permission_lookup_failed');
    expect(reviewScanJob).toContain(
      'fleet_row "${FPR}" \'blocked\' "author_permission_${FPERM:-none}"',
    );
    expect(reviewScanJob).toContain('report_forced_takeover_blocked');
    expect(reviewScanJob).toContain('<!-- autofix-status -->');
    expect(reviewScanJob).toContain('AutoFix blocked');
    expect(reviewScanJob).toContain('exit 1');

    // The status read is the only `if` in this helper testing a PIPELINE, so
    // it carries pipefail itself instead of inheriting it. Pinned textually
    // because the behavioural case above can only observe its ABSENCE by
    // dropping the ambient option — a reader of the YAML alone would not see
    // why one command substitution differs from its neighbours.
    expect(reviewScanJob).toContain(
      'if status_ids="$(set -o pipefail; gh api "repos/${REPO}/issues/${FORCED_PR}/comments" --paginate',
    );
    // And the ambient half: `shell: bash` is what expands to `bash --noprofile
    // --norc -eo pipefail`, which every other gh|jq pipeline in this file (the
    // scan's `| jq -s 'add // []'` writers) relies on WITHOUT saying so. Drop
    // this default and those go silently green on empty input; the harnesses
    // above would keep passing, since they set the option themselves.
    expect(workflow).toMatch(/\ndefaults:\n {2}run:\n {4}shell: 'bash'\n/);

    const runBlock = reviewScanJob.match(/run: \|-\n([\s\S]*)$/)?.[1];
    expect(runBlock).toBeTruthy();
    const syntax = spawnSync('bash', ['-n'], {
      encoding: 'utf8',
      input: runBlock.replace(/^ {10}/gm, ''),
    });
    expect({ status: syntax.status, stderr: syntax.stderr }).toEqual({
      status: 0,
      stderr: '',
    });
  });

  it('answers terminal permission states without retrying them', () => {
    const readPermission = reviewScanJob.match(
      /(read_live_permission\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    expect(readPermission).toBeTruthy();
    // 'none' MUST be in the accepted set. Without it the `case *)` arms that
    // render author_permission_${FPERM:-none} are unreachable dead code and
    // every bot/org author falls through to permission_lookup_failed instead.
    expect(readPermission).toContain(
      '^(admin|maintain|write|triage|read|none)$',
    );

    const runPermission = (ghBody, login = 'qqqys') => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-perm-'));
      try {
        const callsFile = join(dir, 'calls');
        writeFileSync(
          join(dir, 'gh'),
          `#!/bin/bash\nprintf 'call\\n' >> '${callsFile}'\n${ghBody}\n`,
        );
        chmodSync(join(dir, 'gh'), 0o755);
        const result = spawnSync(
          'bash',
          [
            '-c',
            [
              'set -eo pipefail',
              'sleep() { :; }',
              readPermission.replace(/\n {10}/g, '\n'),
              `read_live_permission '${login}' || exit $?`,
            ].join('\n'),
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
            },
            encoding: 'utf8',
          },
        );
        const calls = existsSync(callsFile)
          ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length
          : 0;
        return {
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          calls,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // Bot-type logins (dependabot[bot], github-actions[bot], renovate[bot])
    // and org logins answer HTTP 200 with permission 'none' — a definitive
    // "holds nothing here", settled in ONE call.
    expect(runPermission("printf '%s' 'none'\nexit 0")).toMatchObject({
      status: 0,
      stdout: 'none',
      calls: 1,
    });
    // A login that does not exist answers HTTP 404 — equally definitive.
    expect(
      runPermission("printf 'gh: Not Found (HTTP 404)\\n' >&2\nexit 1"),
    ).toMatchObject({ status: 0, stdout: 'none', calls: 1 });
    // An empty login can only ever 404, so it is answered without a call.
    expect(runPermission("printf '%s' 'write'\nexit 0", '')).toMatchObject({
      status: 0,
      stdout: 'none',
      calls: 0,
    });
    // Every real grant level passes through verbatim, one call each.
    for (const permission of ['admin', 'maintain', 'write', 'triage', 'read']) {
      expect(
        runPermission(`printf '%s' '${permission}'\nexit 0`),
      ).toMatchObject({ status: 0, stdout: permission, calls: 1 });
    }
    // A genuinely transient answer still burns the full retry budget and
    // reports failure: collapsing 5xx into 'none' would silently reject an
    // author who actually holds write.
    const transient = runPermission(
      "printf 'gh: Server Error (HTTP 502)\\n' >&2\nexit 1",
    );
    expect(transient.status).toBe(1);
    expect(transient.calls).toBe(3);
    expect(transient.stderr).toContain('(attempt 3/3)');
    // gh's own diagnosis rides along instead of being discarded to /dev/null —
    // a rate limit, an expired PAT and a 5xx are indistinguishable without it.
    expect(transient.stderr).toContain('HTTP 502');
  });

  it('wires forced admission end to end: reader, classifier, permission gate, reporter', () => {
    // The four pieces are unit-pinned above; this runs the ACTUAL gate that
    // joins them, so a rewiring (wrong reason string, a gate that exits 1 on a
    // routine rejection, a reporter that never sees the reason) fails here.
    const readMeta = reviewScanJob.match(
      /(read_forced_pr_meta\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const readPermission = reviewScanJob.match(
      /(read_live_permission\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const classifier = reviewScanJob.match(
      /(forced_admission_reason\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const reportBlocked = reviewScanJob.match(
      /(report_forced_takeover_blocked\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const gate = reviewScanJob.match(
      /(if ! META="\$\(read_forced_pr_meta\)"; then[\s\S]*?\n {14}exit 0\n {12}fi)/,
    )?.[1];
    expect(readMeta).toBeTruthy();
    expect(readPermission).toBeTruthy();
    expect(classifier).toBeTruthy();
    expect(reportBlocked).toBeTruthy();
    expect(gate).toBeTruthy();

    const forkMeta = JSON.stringify({
      number: 8320,
      state: 'OPEN',
      author: { login: 'renovate[bot]' },
      headRefName: 'topic',
      baseRefName: 'main',
      isCrossRepository: true,
      labels: [{ name: 'autofix/takeover' }],
      maintainerCanModify: true,
    });

    const inRepoMeta = JSON.stringify({
      ...JSON.parse(forkMeta),
      author: { login: 'qqqys' },
      isCrossRepository: false,
    });
    const statusPage = JSON.stringify([
      {
        id: 123,
        user: { login: 'qwen-code-dev-bot' },
        body: '<!-- autofix-status -->\n\n🔄 working',
      },
    ]);

    // permission 'transient' makes every collaborator lookup answer HTTP 502,
    // the only input that reaches permission_lookup_failed.
    const runGate = (permission, metaJson = forkMeta) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-wiring-'));
      try {
        const callsFile = join(dir, 'calls');
        const outputFile = join(dir, 'github-output');
        writeFileSync(outputFile, '');
        writeFileSync(
          join(dir, 'gh'),
          `#!/bin/bash
printf '%q ' "$@" >> '${callsFile}'
printf '\\n' >> '${callsFile}'
case "$1 $2" in
  'pr view') printf '%s' '${metaJson}'; exit 0 ;;
  'api user') printf '%s' 'qwen-code-dev-bot'; exit 0 ;;
esac
case "$2" in
  *collaborators/*/permission)
    if [[ '${permission}' == 'transient' ]]; then
      printf 'gh: Server Error (HTTP 502)\\n' >&2
      exit 1
    fi
    printf '%s' '${permission}'; exit 0 ;;
  */issues/8320/comments) printf '%s' '${statusPage}'; exit 0 ;;
esac
[[ "$1 $2 $3" == 'api --method PATCH' ]] && exit 0
exit 1
`,
        );
        chmodSync(join(dir, 'gh'), 0o755);
        const result = spawnSync(
          'bash',
          [
            '-c',
            [
              // Production shell options: `bash --noprofile --norc -eo
              // pipefail` (defaults.run.shell: bash). The gate runs at top
              // level there, so errexit is live for it here too.
              'set -eo pipefail',
              'sleep() { :; }',
              readMeta.replace(/\n {10}/g, '\n'),
              readPermission.replace(/\n {10}/g, '\n'),
              classifier.replace(/\n {10}/g, '\n'),
              reportBlocked.replace(/\n {10}/g, '\n'),
              gate.replace(/\n {12}/g, '\n'),
              'echo "ADMITTED:${ADMISSION_REASON}"',
            ].join('\n'),
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              FORCED_PR: '8320',
              DRY_RUN: 'false',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              TAKEOVER_LABEL: 'autofix/takeover',
              SKIP_LABEL: 'autofix/skip',
              GITHUB_RUN_ID: '30778039590',
              GITHUB_SERVER_URL: 'https://ghes.example.com',
              GITHUB_OUTPUT: outputFile,
            },
            encoding: 'utf8',
          },
        );
        return {
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          calls: readFileSync(callsFile, 'utf8'),
          output: readFileSync(outputFile, 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // A fork author holding nothing is a ROUTINE rejection: green run, the
    // reason names the actual permission, and the blocked comment carries the
    // remedy that can actually clear it. Before 'none' was a terminal answer
    // this exited 1 and promised a scheduled retry that could never succeed.
    const rejected = runGate('none');
    expect(rejected.status).toBe(0);
    expect(rejected.stdout).toContain('rejected: author_permission_none');
    expect(rejected.stdout).not.toContain('permission_lookup_failed');
    expect(rejected.output).toContain('has_targets=false');
    expect(rejected.calls).toContain('Grant the fork author write access');
    // The gate never reaches the 'ADMITTED' echo — it exits inside the block.
    expect(rejected.stdout).not.toContain('ADMITTED:');

    // A write-holding fork author falls through the gate as eligible.
    const admitted = runGate('write');
    expect(admitted.status).toBe(0);
    expect(admitted.stdout).toContain('admitted (author renovate[bot]=write)');
    expect(admitted.stdout).toContain('ADMITTED:eligible');
    expect(admitted.calls).not.toContain('--method');

    // In-repo PRs are gated by author/label ALONE — the live-permission call
    // is fork-only. Without this case, deleting the `isCrossRepository == true`
    // conjunct keeps the whole suite green while an in-repo takeover PR whose
    // author was demoted gets rejected as author_permission_read.
    const inRepo = runGate('read', inRepoMeta);
    expect(inRepo.status).toBe(0);
    expect(inRepo.stdout).toContain('ADMITTED:eligible');
    expect(inRepo.calls).not.toContain('collaborators');
    expect(inRepo.calls).not.toContain('AutoFix blocked');

    // A genuinely transient permission answer is the ONE path that still reds
    // the run, and it must post the blocked status before it does. Without
    // this case, flipping that `exit 1` to `exit 0` ships green and restores
    // the silent-success failure mode this PR exists to remove.
    const lookupFailed = runGate('transient');
    expect(lookupFailed.status).toBe(1);
    expect(lookupFailed.stdout).not.toContain('ADMITTED:');
    expect(lookupFailed.calls).toContain('permission_lookup_failed');
    expect(lookupFailed.calls).toContain('A later scheduled scan will retry');
    expect(lookupFailed.calls).toContain(
      'repos/QwenLM/qwen-code/issues/comments/123',
    );
  });

  it('serializes forced status writes with the matching address job', () => {
    // The prefix is a LITERAL on both sides: job-level `concurrency` cannot
    // read the `env` context, so the two jobs cannot share a constant. Compare
    // the extracted prefixes instead of pinning two independent literals —
    // renaming one side alone silently re-opens the lost-update race on the
    // status comment, and nothing else in the suite would notice.
    // Either quote style: the scan side is double-quoted because its
    // expression embeds `'true'`, which Prettier will not leave escaped.
    const groupOf = (text) =>
      text.match(/\n {4}concurrency:\n {6}group: ['"]([a-z-]+?)-\$\{\{/)?.[1];
    const scanLock = groupOf(reviewScanJob);
    const addressLock = groupOf(reviewAddressJob);
    expect(scanLock).toBeTruthy();
    expect(scanLock).toBe(addressLock);

    // Each side must still key the group on the PR number — a shared prefix
    // with a per-run suffix would serialise nothing.
    expect(reviewScanJob).toContain(
      `group: "${scanLock}-\${{ needs.route.outputs.do_review == 'true' && needs.route.outputs.pr_number || github.run_id }}"`,
    );
    expect(reviewAddressJob).toContain(
      `group: '${addressLock}-\${{ matrix.target.pr }}'`,
    );
    expect(reviewScanJob).toContain('cancel-in-progress: false');
    expect(reviewAddressJob).toContain('cancel-in-progress: false');
  });

  // GitHub evaluates concurrency BEFORE the job `if`, so a predicate broader
  // than the job's own condition lets a run that will only skip take the
  // shared per-PR slot. `route` emits pr_number unconditionally, so without
  // the do_review conjunct a `phase: issue` dispatch carrying pr_number: N
  // queues this skipped job behind PR N's in-flight address round — and
  // `issue-autofix` needs review-scan, so the dispatched issue phase idles
  // with only a "queued" badge to explain it.
  it('keeps the forced-scan lock as narrow as the job condition', () => {
    const groupLine = reviewScanJob.match(/\n {6}group: ['"].*['"]/)?.[0] ?? '';
    expect(groupLine).toContain("needs.route.outputs.do_review == 'true'");
    // A skipped run must fall to a per-run group, never the shared per-PR one.
    expect(groupLine).toContain('github.run_id');
    // The gate the group must mirror, matched on the job's own `if:` block so
    // this stays a comparison and not a restatement of the group line.
    expect(reviewScanJob).toContain(
      "if: |-\n      ${{ needs.route.outputs.do_review == 'true' }}",
    );
  });

  it('exposes exactly one comment command: label-toggle takeover sugar', () => {
    // DESIGN REVERSAL, deliberate and maintainer-mandated: earlier versions
    // pinned the comment surface fully closed. The reopened surface is the
    // narrowest possible form — two exact-match constants whose ONLY side
    // effect is toggling TAKEOVER_LABEL through a PAT-verified job. The
    // label remains the single source of truth: engagement and release
    // happen exclusively via the pull_request label events, so a manual
    // label edit and the command are the same mechanism with two entry
    // points. Allowed senders: the PR author (who may lack label access) or
    // a write+ collaborator.
    expect(workflow).toContain("issue_comment:\n    types:\n      - 'created'");
    expect(workflow).toContain("TAKEOVER_COMMAND: '@qwen-code /takeover'");
    // Cheap expression-level prefilter: comments that cannot be the command
    // never even start the route job.
    expect(workflow).toContain(
      "startsWith(github.event.comment.body, '@qwen-code /takeover')",
    );
    // Exact trimmed-body match only — no user-input parsing, no arguments.
    expect(routeStep).toContain('== "${TAKEOVER_COMMAND}" ]]');
    expect(routeStep).toContain('== "${TAKEOVER_COMMAND} stop" ]]');
    // The command NEVER routes the engine directly (label events do), and
    // the accepted path only records the toggle for the takeover-command
    // job.
    const cmdBranch = routeStep.match(
      /if \[\[ "\$\{EVENT_NAME\}" == 'issue_comment' \]\]; then([\s\S]*?)\n {14}fi/,
    )?.[1];
    expect(cmdBranch).toBeTruthy();
    expect(cmdBranch).not.toContain('DO_REVIEW=true');
    expect(cmdBranch).toContain('TAKEOVER_CMD="${CMD}"');
    // The toggle job is presence-aware and PAT-verified. Label mutations
    // are REST — on older gh builds `gh pr edit` exits 1 on its projectCards
    // lookup.
    expect(workflow).toMatch(
      /takeover-command:[\s\S]*?CI_DEV_BOT_PAT identity[\s\S]*?-f "labels\[\]=\$\{TAKEOVER_LABEL\}"[\s\S]*?gh api -X DELETE "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/labels\//,
    );
    // No other command surface exists.
    expect(workflow).not.toContain('pull_request_review_comment');
    expect(workflow).not.toContain('@qwen-code /autofix');
    expect(workflow).not.toContain('/autofix run');
    expect(workflow).not.toContain('@qwen-code /address-review');
    expect(routeStep).not.toContain('ROUTE_PR="${ISSUE_NUMBER}"');
  });

  it('behaviorally gates the takeover command on body, sender, and PR state', () => {
    // Extract sanitize_number and the issue_comment branch VERBATIM (drift
    // fails the test) and replay with a PATH-stubbed gh for the permission
    // API: author and write+ pass, read-permission strangers do not, bodies
    // with extra text do not, non-PR comments and closed PRs do not.
    const sanitize = routeStep.match(
      /(sanitize_number\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const cmdBranch = routeStep.match(
      /(if \[\[ "\$\{EVENT_NAME\}" == 'issue_comment' \]\]; then[\s\S]*?\n {14}fi)/,
    )?.[1];
    expect(sanitize).toBeTruthy();
    expect(cmdBranch).toBeTruthy();
    const runCmd = ({
      body,
      sender,
      author = 'human-a',
      ghPermission = 'read',
      hasPr = 'url',
      state = 'open',
      headRepo = 'QwenLM/qwen-code',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-cmd-'));
      try {
        // The decide branch makes two API shapes: the PR head-repo lookup
        // (fork gate) and the collaborator-permission lookup.
        writeFileSync(
          join(dir, 'gh'),
          `#!/bin/bash\nif [[ "$*" == *"/pulls/"* ]]; then printf '%s' '${headRepo}'; else printf '%s' '${ghPermission}'; fi\n`,
        );
        chmodSync(join(dir, 'gh'), 0o755);
        const out = execFileSync(
          'bash',
          [
            '-c',
            `${sanitize.replace(/\n {10}/g, '\n')}\nEVENT_NAME=issue_comment\nTAKEOVER_CMD=''\nTAKEOVER_FROM=''\nCMD_PR=''\n${cmdBranch.replace(/\n {14}/g, '\n')}\nprintf '%s|%s' "$TAKEOVER_CMD" "$CMD_PR"`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              COMMENT_BODY: body,
              SENDER_LOGIN: sender,
              COMMENT_PR_AUTHOR: author,
              HAS_PR_URL: hasPr,
              ISSUE_STATE: state,
              ISSUE_NUMBER: '7165',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              TAKEOVER_COMMAND: '@qwen-code /takeover',
              TAKEOVER_LABEL: 'autofix/takeover',
              REPO: 'QwenLM/qwen-code',
              GITHUB_TOKEN: 'x',
            },
            encoding: 'utf8',
          },
        );
        return out.split('\n').at(-1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // PR author engages and releases without LABEL permission — but the
    // privilege is LIVE: the author must still hold triage+ today (an
    // ex-member's durable authorship no longer summons the bot).
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'human-a',
        ghPermission: 'triage',
      }),
    ).toBe('add|7165');
    expect(
      runCmd({
        body: '  @qwen-code /takeover stop  ',
        sender: 'human-a',
        ghPermission: 'triage',
      }),
    ).toBe('remove|7165');
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'human-a',
        ghPermission: 'read',
      }),
    ).toBe('|');
    // A write+ collaborator may command someone else's PR.
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'maintainer-b',
        ghPermission: 'write',
      }),
    ).toBe('add|7165');
    // Read-permission strangers are ignored.
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'stranger-c',
        ghPermission: 'read',
      }),
    ).toBe('|');
    // Extra text is NOT a command (exact match only).
    expect(
      runCmd({ body: '@qwen-code /takeover please', sender: 'human-a' }),
    ).toBe('|');
    // Non-PR comments and closed PRs are ignored; so is the bot itself.
    expect(
      runCmd({ body: '@qwen-code /takeover', sender: 'human-a', hasPr: '' }),
    ).toBe('|');
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'human-a',
        state: 'closed',
      }),
    ).toBe('|');
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'qwen-code-dev-bot',
        author: 'qwen-code-dev-bot',
      }),
    ).toBe('|');
    // Author privilege is IN-REPO only: a fork-PR author cannot summon
    // PAT-authored writes onto their own PR (silent drop)…
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'human-a',
        headRepo: 'human-a/qwen-code',
      }),
    ).toBe('|');
    // …while a write+ maintainer still reaches the command job (which then
    // posts the explanatory fork refusal).
    expect(
      runCmd({
        body: '@qwen-code /takeover',
        sender: 'maintainer-b',
        ghPermission: 'write',
        headRepo: 'human-a/qwen-code',
      }),
    ).toBe('add|7165');
  });

  it('behaviorally parses the takeover round seed and keeps every other body closed', () => {
    // '@qwen-code /takeover from N' is one of the TWO parameterized command
    // forms, so it is one of the two places a value is read out of a comment
    // body. Replay
    // the issue_comment branch VERBATIM (drift fails) and pin both halves:
    // the literal prefix must still match TAKEOVER_COMMAND byte-for-byte, and
    // the tail must be a bounded integer. Everything else — a prefixed body, a
    // 'stop from N' hybrid, double spaces, a 3-digit number, a shell/command
    // substitution payload — must fail CLOSED to "not an exact command", which
    // is the property the constants-only discipline bought in the first place.
    const sanitize = routeStep.match(
      /(sanitize_number\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    const cmdBranch = routeStep.match(
      /(if \[\[ "\$\{EVENT_NAME\}" == 'issue_comment' \]\]; then[\s\S]*?\n {14}fi)/,
    )?.[1];
    expect(sanitize).toBeTruthy();
    expect(cmdBranch).toBeTruthy();
    const seedOf = (body) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-from-'));
      try {
        writeFileSync(
          join(dir, 'gh'),
          `#!/bin/bash\nif [[ "$*" == *"/pulls/"* ]]; then printf '%s' 'QwenLM/qwen-code'; else printf '%s' 'write'; fi\n`,
        );
        chmodSync(join(dir, 'gh'), 0o755);
        // TAKEOVER_FROM is echoed through sanitize_number exactly as the
        // route step's own output line does, so a value that survives the
        // parser but not the re-validation shows up here as empty.
        const out = execFileSync(
          'bash',
          [
            '-c',
            `${sanitize.replace(/\n {10}/g, '\n')}\nEVENT_NAME=issue_comment\nTAKEOVER_CMD=''\nTAKEOVER_FROM=''\nCMD_PR=''\n${cmdBranch.replace(/\n {14}/g, '\n')}\nprintf '%s|%s' "$TAKEOVER_CMD" "$(sanitize_number "$TAKEOVER_FROM")"`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              COMMENT_BODY: body,
              SENDER_LOGIN: 'maintainer-b',
              COMMENT_PR_AUTHOR: 'human-a',
              HAS_PR_URL: 'url',
              ISSUE_STATE: 'open',
              ISSUE_NUMBER: '7165',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              TAKEOVER_COMMAND: '@qwen-code /takeover',
              TAKEOVER_LABEL: 'autofix/takeover',
              REPO: 'QwenLM/qwen-code',
              GITHUB_TOKEN: 'x',
            },
            encoding: 'utf8',
          },
        ).split('\n');
        return out.at(-1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // Seeded engagement, including surrounding whitespace (the body is
    // trimmed before matching) and the two-digit upper end.
    expect(seedOf('@qwen-code /takeover from 3')).toBe('add|3');
    expect(seedOf('  @qwen-code /takeover from 12  ')).toBe('add|12');
    expect(seedOf('@qwen-code /takeover from 99')).toBe('add|99');
    // A trailing NEWLINE engages through a different mechanism than the
    // trailing-space body above, so one fixture cannot cover both: sed is
    // line-oriented (af-083), the newline is a record terminator, and it is
    // the surrounding $(...) that strips it.
    expect(seedOf('@qwen-code /takeover from 4\n')).toBe('add|4');
    // 'from 0' is the explicit no-seed spelling: it must engage exactly like
    // the bare command rather than being rejected, so a maintainer who types
    // it gets management, not silence.
    expect(seedOf('@qwen-code /takeover from 0')).toBe('add|0');
    // Zero-padded spellings canonicalize to decimal at capture: the seed
    // reaches bare-context bash arithmetic downstream, where a leading zero
    // means octal — '08'/'09' error outright and silently drop the seed
    // note — and '00' lands on the explicit no-seed spelling '0'.
    expect(seedOf('@qwen-code /takeover from 08')).toBe('add|8');
    expect(seedOf('@qwen-code /takeover from 01')).toBe('add|1');
    expect(seedOf('@qwen-code /takeover from 00')).toBe('add|0');
    // The unparameterized forms are untouched.
    expect(seedOf('@qwen-code /takeover')).toBe('add|');
    expect(seedOf('@qwen-code /takeover stop')).toBe('remove|');
    // Fail-closed set. 'stop from 3' is the interesting one: it must NOT
    // release (the exact-'stop' match misses) and must NOT engage (the
    // prefix is not TAKEOVER_COMMAND) — an ambiguous body does nothing.
    for (const body of [
      '@qwen-code /takeover stop from 3',
      '@qwen-code /takeover from 100',
      '@qwen-code /takeover from 3x',
      '@qwen-code /takeover from -1',
      '@qwen-code /takeover from',
      '@qwen-code /takeover  from 3',
      '@qwen-code /takeoverfrom 3',
      'please @qwen-code /takeover from 3',
      '@qwen-code /takeover from 3 please',
      '@qwen-code /takeover from 3; rm -rf /',
      '@qwen-code /takeover from $(id)',
      '@qwen-code /takeover from `id`',
      // A leading NEWLINE fails closed for a different reason than the
      // prefixed bodies above: $(...) strips only TRAILING newlines, so
      // BODY_TRIMMED keeps the '\n'; the end-anchored `from N` regex (af-007)
      // still matches, but BASH_REMATCH[1] then fails the TAKEOVER_COMMAND
      // comparison. Production stops it earlier at the router prefilter
      // (af-004); this pins the in-job trim itself.
      '\n@qwen-code /takeover from 4',
      // An INTERIOR newline fails closed too, and is the only body here that
      // pins it: the `from N` regex (af-007) is end-anchored, so trailing
      // prose blocks the match. Without this a first-line-only trim would
      // silently engage a comment that merely quotes the command.
      '@qwen-code /takeover from 4\nthanks',
    ]) {
      expect(seedOf(body)).toBe('|');
    }
    // The captured value crosses a GITHUB_OUTPUT write and two
    // job-boundary wires no behavioral harness exercises — every replay
    // injects CMD_FROM directly, starting inside a single job — so pin
    // them verbatim like the suite's other wires: a deleted or typo'd
    // link would silently degrade 'from N' to a bare '/takeover' with the
    // whole suite still green.
    expect(workflow).toContain(
      'echo "takeover_from=$(sanitize_number "${TAKEOVER_FROM}")" >> "${GITHUB_OUTPUT}"',
    );
    expect(workflow).toContain(
      "takeover_from: '${{ steps.decide.outputs.takeover_from }}'",
    );
    expect(workflow).toContain(
      "CMD_FROM: '${{ needs.route.outputs.takeover_from }}'",
    );
  });
});
