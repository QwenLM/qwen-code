/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  subprocessTimeoutMs,
  workflow,
  designDoc,
  ciWorkflow,
  reviewVerificationRunner,
  pushAndReportScriptPath,
  pushAndReportScript,
  loopOwnedLanesJson,
  autofixRunnerScriptPath,
  reviewScanJob,
  reviewAddressReportStep,
  repairVerificationGateStep,
  prepareBranchAndFeedbackStep,
  verificationGateSteps,
  readAutofixSkill,
  stepCapsOf,
  withRunnerDir,
  runAutofixRunner,
} from './qwen-autofix-fixtures.js';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { getWorkflowJob } from './workflow-helpers.js';

describe('growth-audit hardening: park wake set and verdict pipeline (round 3)', () => {
  it('skips the scan stale-base update while a conflict handoff pends', () => {
    // The loop's OWN head move must not fire wake checks while parked: an
    // update-branch merge re-fires every synchronize-triggered workflow on
    // the new head, and those loop-generated checks complete after both
    // park clocks — lifting the park with zero human activity and feeding
    // CONSEC_FAIL toward a terminal lockout on the exact PR a human is
    // settling (probe-verified entrance). The scan block mirrors prepare's
    // conflict-handoff idempotence wake set; execute the real block.
    expect(reviewScanJob).toContain(
      '&& "${CONFLICT_PARKED}" != \'true\' && "${CONV_PARKED}" != \'true\' ]]',
    );
    const scanParkGateBlock = reviewScanJob.match(
      /CONFLICT_PARKED='false'[\s\S]*?rm -f "\$\{WORKDIR\}\/rv\.scan\.json" "\$\{WORKDIR\}\/rc\.scan\.json" "\$\{WORKDIR\}\/checks\.scan\.json"\n {12}fi\n/,
    )?.[0];
    expect(scanParkGateBlock).toBeTruthy();
    const T0 = '2026-01-01T00:00:00Z';
    const runScanPark = ({
      markerWin = 'W1',
      ic = [],
      rv = [],
      rc = [],
      checks = [],
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'scan-park-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      try {
        const marker = {
          user: { login: 'qwen-code-dev-bot' },
          created_at: T0,
          body: `<!-- autofix-growth-audit verdict=conflict win=${markerWin} -->`,
        };
        writeFileSync(join(dir, 'ic.json'), JSON.stringify([marker, ...ic]));
        writeFileSync(join(dir, 'rv.fixture.json'), JSON.stringify(rv));
        writeFileSync(join(dir, 'rc.fixture.json'), JSON.stringify(rc));
        writeFileSync(
          join(bin, 'gh'),
          [
            '#!/bin/bash',
            'case " $* " in',
            '  *reviews*) cat "${RV_FIXTURE}" ;;',
            '  *comments*) cat "${RC_FIXTURE}" ;;',
            '  *) echo "[]" ;;',
            'esac',
          ].join('\n'),
        );
        chmodSync(join(bin, 'gh'), 0o755);
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -e\n${scanParkGateBlock}\nprintf '%s' "$CONFLICT_PARKED"`,
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              REVIEW_BOT: 'qwen-code-review-bot',
              REARM_KEY: 'W1',
              WORKDIR: dir,
              REPO: 'o/r',
              PR: '1',
              CHECKS_JSON: JSON.stringify(checks),
              TRUSTED_ASSOC: '["OWNER", "MEMBER", "COLLABORATOR"]',
              LOOP_OWNED_LANES: loopOwnedLanesJson,
              RV_FIXTURE: join(dir, 'rv.fixture.json'),
              RC_FIXTURE: join(dir, 'rc.fixture.json'),
            },
          },
        );
        return out.trim().split('\n').pop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // No human response since the marker → parked, no head move.
    expect(runScanPark({})).toBe('true');
    // A trusted-human comment or review after the marker lifts the gate —
    // the base update may resume once a human is engaged.
    expect(
      runScanPark({
        ic: [
          {
            user: { login: 'alice' },
            author_association: 'MEMBER',
            created_at: '2026-01-02T00:00:00Z',
            body: 'decision: option B',
          },
        ],
      }),
    ).toBe('false');
    expect(
      runScanPark({
        rv: [
          {
            user: { login: 'alice' },
            author_association: 'OWNER',
            state: 'COMMENTED',
            submitted_at: '2026-01-02T00:00:00Z',
            body: 'take direction B',
          },
        ],
      }),
    ).toBe('false');
    // A marker under a DEAD window key (re-armed since) parks nothing.
    expect(runScanPark({ markerWin: 'W0' })).toBe('false');
    // Loop-generated checks do not lift the gate either: the patrol's
    // same-head re-run failure is excluded by the shared workflow filter.
    expect(
      runScanPark({
        checks: [
          {
            name: 'build',
            workflowName: 'Qwen CI Failure Patrol',
            conclusion: 'FAILURE',
            completedAt: '2026-01-02T00:00:00Z',
          },
        ],
      }),
    ).toBe('true');
    // …but a genuinely external failing check still lifts it.
    expect(
      runScanPark({
        checks: [
          {
            name: 'build',
            workflowName: 'Qwen Code CI',
            conclusion: 'FAILURE',
            completedAt: '2026-01-02T00:00:00Z',
          },
        ],
      }),
    ).toBe('false');
  });

  it('behaviorally trips the convergence breaker on N signal rounds and resumes on a human response (#10107)', () => {
    // The review side publishes its convergence diagnosis as `rec` codes in
    // the posted ledger marker; the scan gate is the consumer. The streak
    // is trailing-consecutive over marker ROUNDS (a dismissed review and
    // its same-round re-run count once), a healthy or pre-field marker
    // resets it, and the boundary is max(window key, newest trusted-human
    // activity) — a human response IS the resume signal. Execute the real
    // boundary+streak block against fixture state.
    const streakBlock = reviewScanJob.match(
      /\[\[ "\$\{CONVERGENCE_BREAK_ROUNDS\}" =~ [\s\S]*?\|\| CONV_STREAK=0\n/,
    )?.[0];
    expect(streakBlock).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), 'autofix-conv-'));
    try {
      const led = (round, rec) =>
        `<!-- qwen-review-ledger ${JSON.stringify({
          v: 1,
          round,
          findings: [],
          ...(rec === undefined ? {} : { rec }),
        })} -->`;
      const botReview = (at, round, rec) => ({
        user: { login: 'qwen-code-review-bot' },
        submitted_at: at,
        state: 'CHANGES_REQUESTED',
        body: `findings… ${led(round, rec)}`,
      });
      const readState = ({ rv = [], rc = [], ic = [], rearmKey = 'none' }) => {
        writeFileSync(join(dir, 'rv.json'), JSON.stringify(rv));
        writeFileSync(join(dir, 'rc.json'), JSON.stringify(rc));
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(ic));
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -e\nWORKDIR='${dir}'\nREARM_KEY='${rearmKey}'\n` +
              `REVIEW_BOT=qwen-code-review-bot\nAUTOFIX_BOT=qwen-code-dev-bot\n` +
              `TRUSTED_ASSOC='["OWNER", "MEMBER", "COLLABORATOR"]'\n` +
              `CONVERGENCE_BREAK_ROUNDS='not-a-number'\n` +
              `CONVERGENCE_SIGNAL_CODES='["root-cause-triage","successor-chain","batch-fixes","stem-surface"]'\n` +
              `${streakBlock.replace(/\n {12}/g, '\n')}\n` +
              `printf '\\n%s %s' "$CONV_STREAK" "$CONVERGENCE_BREAK_ROUNDS"`,
          ],
          { encoding: 'utf8' },
        );
        const [streak, cap] = out.split('\n').at(-1).split(' ');
        return { streak: Number(streak), cap: Number(cap) };
      };
      const T = (h) => `2026-01-01T0${h}:00:00Z`;
      const threeSignals = [
        botReview(T(1), 3, ['root-cause-triage']),
        botReview(T(2), 4, ['batch-fixes', 'stem-surface']),
        botReview(T(3), 5, ['root-cause-triage', 'batch-fixes']),
      ];
      // Three signal rounds, nobody in between → the breaker's bar, and the
      // malformed knob fell back to its default at the read site.
      expect(readState({ rv: threeSignals })).toEqual({ streak: 3, cap: 3 });
      // A healthy round (marker, no codes) resets; so does a pre-field
      // marker from a CLI predating `rec` — not evidence of divergence.
      for (const rec of [undefined, []]) {
        expect(
          readState({
            rv: [
              botReview(T(1), 3, ['batch-fixes']),
              botReview(T(2), 4, rec),
              botReview(T(3), 5, ['batch-fixes']),
            ],
          }).streak,
        ).toBe(1);
      }
      // 'land-and-defer' is an exit signal, not a divergence one.
      expect(
        readState({ rv: [botReview(T(1), 3, ['land-and-defer'])] }).streak,
      ).toBe(0);
      // 'successor-chain' is a divergence signal like the other wired
      // codes — the gate's list is the CLI vocabulary minus the ONE
      // documented exit code ('land-and-defer'); the lockstep test pins
      // that contract on both ends.
      expect(
        readState({ rv: [botReview(T(1), 3, ['successor-chain'])] }).streak,
      ).toBe(1);
      // A dismissed review and its same-round re-run count once — the
      // NEWEST marker speaks for the round (here: the healthy re-run).
      expect(
        readState({
          rv: [
            botReview(T(1), 3, ['batch-fixes']),
            { ...botReview(T(2), 4, ['batch-fixes']), state: 'DISMISSED' },
            botReview(T(3), 4, []),
          ],
        }).streak,
      ).toBe(0);
      // A review with no parseable marker is not a round — a fallback stub
      // between signal rounds neither counts nor resets.
      expect(
        readState({
          rv: [
            botReview(T(1), 3, ['batch-fixes']),
            {
              user: { login: 'qwen-code-review-bot' },
              submitted_at: T(2),
              state: 'COMMENTED',
              body: 'fallback — no marker',
            },
            botReview(T(3), 4, ['batch-fixes']),
          ],
        }).streak,
      ).toBe(2);
      // A trusted-human response moves the boundary: only rounds AFTER it
      // count, so every human touch grants a fresh N-round runway.
      expect(
        readState({
          rv: threeSignals,
          ic: [
            {
              user: { login: 'alice' },
              author_association: 'OWNER',
              created_at: T(2),
              body: 'split the cluster out',
            },
          ],
        }).streak,
      ).toBe(1);
      // …but the review bot, an untrusted login, and @qwen-code command
      // comments move nothing (commands act through their own routes).
      expect(
        readState({
          rv: threeSignals,
          ic: [
            {
              user: { login: 'qwen-code-review-bot' },
              author_association: 'NONE',
              created_at: T(2),
              body: 'suggestion digest',
            },
            {
              user: { login: 'drive-by' },
              author_association: 'NONE',
              created_at: T(2),
              body: 'bump',
            },
            {
              user: { login: 'alice' },
              author_association: 'OWNER',
              created_at: T(2),
              body: '@qwen-code /takeover',
            },
          ],
        }).streak,
      ).toBe(3);
      // The window key is the other boundary: /retry or re-engaging resets
      // the breaker exactly like every other census.
      expect(readState({ rv: threeSignals, rearmKey: T(2) }).streak).toBe(1);
      // A marker whose payload parses to a NON-object (number, string,
      // array, boolean) is skipped like an unparseable one. Under jq >=
      // 1.7 (the CI/production platform) the old `!= null` select let
      // `.led.round` raise "Cannot index number" outside any try — the
      // `|| echo 0` fallback turned one bad marker into CONV_STREAK=0 for
      // the WHOLE window. jq 1.6 masks the crash (its assignment's
      // try scope swallows the downstream error), so this witness bites
      // only on 1.7+.
      expect(
        readState({
          rv: [
            botReview(T(1), 3, ['batch-fixes']),
            {
              user: { login: 'qwen-code-review-bot' },
              submitted_at: T(2),
              state: 'CHANGES_REQUESTED',
              body: '<!-- qwen-review-ledger 42 -->',
            },
            botReview(T(3), 5, ['batch-fixes']),
          ],
        }).streak,
      ).toBe(2);
      // A trusted-human REVIEW moves the boundary too — the notice
      // promises "a review or comment counts", so the reviews arm's
      // state filter and submitted_at field must decide here.
      expect(
        readState({
          rv: [
            ...threeSignals,
            {
              user: { login: 'alice' },
              author_association: 'MEMBER',
              submitted_at: T(2),
              state: 'COMMENTED',
              body: 'review feedback, not an issue comment',
            },
          ],
        }).streak,
      ).toBe(1);
      // An APPROVE-state review is a maintainer response too — the notice
      // promises "a review or comment counts", and a maintainer who resolves
      // the flagged issues themselves approves without a separate comment.
      expect(
        readState({
          rv: [
            ...threeSignals,
            {
              user: { login: 'alice' },
              author_association: 'OWNER',
              submitted_at: T(4),
              state: 'APPROVED',
              body: 'resolved the flagged issues myself',
            },
          ],
        }).streak,
      ).toBe(0);
      // A DISMISSED review keeps the boundary where the human put it: a
      // resume review later dismissed (manually, or by dismiss-stale on a
      // force-push) must not snap the boundary back to the window key and
      // silently re-park under the stale pre-resume notice.
      expect(
        readState({
          rv: [
            ...threeSignals,
            {
              user: { login: 'alice' },
              author_association: 'OWNER',
              submitted_at: T(4),
              state: 'DISMISSED',
              body: 'resume review, dismissed later',
            },
          ],
        }).streak,
      ).toBe(0);
      // The streak is trailing-consecutive in TIME, not in round number:
      // jq's group_by re-sorts the deduped rounds by the grouping key, so
      // the reduce re-sorts by submitted_at first. Rounds land out of order
      // exactly where the per-round dedup exists for them — a dismissed
      // round's re-run. Rounds 3-6 signal at T1-T4, then round 3's HEALTHY
      // re-run lands at T5: the newest event is healthy, so the trailing
      // streak is 0 even though round-number order reads a signal tail of
      // three — a false park in the unsafe direction.
      expect(
        readState({
          rv: [
            botReview(T(1), 3, ['batch-fixes']),
            botReview(T(2), 4, ['batch-fixes']),
            botReview(T(3), 5, ['batch-fixes']),
            botReview(T(4), 6, ['batch-fixes']),
            botReview(T(5), 3, []),
          ],
        }).streak,
      ).toBe(0);
      // Control: a late SIGNAL re-run extends in time order too.
      expect(
        readState({
          rv: [
            botReview(T(1), 3, []),
            botReview(T(2), 4, ['batch-fixes']),
            botReview(T(3), 5, ['batch-fixes']),
            botReview(T(4), 6, ['batch-fixes']),
            botReview(T(5), 3, ['batch-fixes']),
          ],
        }).streak,
      ).toBe(4);
      // An edited body can hold more than one marker; the NEWEST describes
      // the round — a `last` → `first` mutation stays green on every
      // single-marker body, so pin a two-marker one: a healthy marker
      // edited in AFTER the original signal marker speaks for the round.
      expect(
        readState({
          rv: [
            botReview(T(1), 3, ['batch-fixes']),
            botReview(T(2), 4, ['batch-fixes']),
            {
              user: { login: 'qwen-code-review-bot' },
              submitted_at: T(3),
              state: 'CHANGES_REQUESTED',
              body: `findings… ${led(5, ['batch-fixes'])} amended after re-check ${led(5, [])}`,
            },
          ],
        }).streak,
      ).toBe(0);
      // The boundary reads the NEWEST trusted-human activity, not the
      // first: a `min` would anchor the boundary at the first response
      // forever, and every later response — the act the notice says
      // resumes the loop — would fail to advance it.
      expect(
        readState({
          rv: threeSignals,
          ic: [
            {
              user: { login: 'alice' },
              author_association: 'OWNER',
              created_at: T(2),
              body: 'looking into it',
            },
            {
              user: { login: 'alice' },
              author_association: 'OWNER',
              created_at: T(4),
              body: 'keep going',
            },
          ],
        }).streak,
      ).toBe(0);
      // The loop's own convergence-break notice must not count as
      // trusted-human activity even though its author carries a trusted
      // association on this repo — the marker is not in the
      // machine-marker exclusion regex, so the bot-login filter is the
      // only thing keeping the park from self-disarming on its own
      // notice.
      expect(
        readState({
          rv: threeSignals,
          ic: [
            {
              user: { login: 'qwen-code-dev-bot' },
              author_association: 'MEMBER',
              created_at: T(2),
              body: '<!-- autofix-convergence-break --> notice',
            },
          ],
        }).streak,
      ).toBe(3);
      // Wiring: the trip parks the candidate before target emission, posts
      // the once-per-boundary notice under its own marker, and is a PARK —
      // never the fleet shepherd's terminal-stop headline.
      expect(reviewScanJob).toContain(
        'fleet_row "${PR}" \'convergence-parked\'',
      );
      // The release lever only exists under the takeover label, so the
      // notice branches on it like the cap notices — two CONV_BODY texts,
      // both under the park marker, neither a terminal-stop headline.
      const noticeBodies =
        reviewScanJob.match(
          /CONV_BODY="\$\(printf '⏸️ AutoFix paused by a review convergence signal[^\n]*/g,
        ) ?? [];
      expect(noticeBodies).toHaveLength(2);
      for (const body of noticeBodies) {
        expect(body).toContain('<!-- autofix-convergence-break -->');
        expect(body).not.toContain('🤖 AutoFix stopped');
        // The codes clause claims exactly what CONV_CODES derives: the
        // union since the last maintainer response, not the window key.
        expect(body).toContain(
          'codes observed since the last maintainer response',
        );
        expect(body).toContain('自上次维护者响应以来观察到的信号码');
      }
      expect(noticeBodies[0]).toContain('stop` to release takeover');
      expect(noticeBodies[1]).toContain('to take it over');
      expect(reviewScanJob).toContain('--body "${CONV_BODY}"');
      expect(reviewScanJob).toContain(
        'select((.body // "") | contains("<!-- autofix-convergence-break -->"))',
      );
      // Trip branch, EXECUTED: the -ge threshold, the park's `continue`,
      // the once-per-boundary notice dedup, and the CONV_CODES union are
      // the breaker's core effect — a substring pin cannot see a threshold
      // off by one, a missing `continue` (the parked PR still dispatched),
      // or a dedup that reposts every scan. Run the real block through a
      // loop (a `continue` needs one); a sentinel after the block says
      // whether the candidate fell through to dispatch or parked.
      // The verdict derives ABOVE the stale-base update (a base merge into
      // a parked PR would self-lift the park); the trip branch is the park
      // ACTION on that verdict. The harness runs the production order:
      // boundary+streak read, verdict derivation, then the action.
      const parkedDerivation = reviewScanJob.match(
        /CONV_PARKED='false'\n {12}if \[\[ "\$\{CONV_STREAK\}" -ge "\$\{CONVERGENCE_BREAK_ROUNDS\}" \]\]; then\n {14}CONV_PARKED='true'\n {12}else[\s\S]*?\n {12}fi\n/,
      )?.[0];
      expect(parkedDerivation).toBeTruthy();
      const tripBlock = reviewScanJob.match(
        /if \[\[ "\$\{CONV_PARKED\}" == 'true' \]\]; then\n[\s\S]*?\n {14}continue\n/,
      )?.[0];
      expect(tripBlock).toBeTruthy();
      const runTrip = ({
        rv = [],
        ic = [],
        dryRun = 'true',
        noticedAt,
        takeover = 'false',
      }) => {
        writeFileSync(join(dir, 'rv.json'), JSON.stringify(rv));
        writeFileSync(join(dir, 'rc.json'), JSON.stringify([]));
        writeFileSync(
          join(dir, 'ic.json'),
          JSON.stringify(
            noticedAt === undefined
              ? ic
              : [
                  ...ic,
                  {
                    user: { login: 'qwen-code-dev-bot' },
                    created_at: noticedAt,
                    body: '<!-- autofix-convergence-break --> earlier notice',
                  },
                ],
          ),
        );
        const ghCalls = join(dir, 'gh-calls');
        if (existsSync(ghCalls)) rmSync(ghCalls);
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -e\nWORKDIR='${dir}'\nREARM_KEY='none'\nPR=1\nREPO='owner/repo'\n` +
              `DRY_RUN='${dryRun}'\nSKIP_LABEL='autofix/skip'\n` +
              `RETRY_COMMAND='@qwen-code /retry'\nTAKEOVER_COMMAND='@qwen-code /takeover'\n` +
              `HAS_TAKEOVER='${takeover}'\n` +
              `REVIEW_BOT=qwen-code-review-bot\nAUTOFIX_BOT=qwen-code-dev-bot\n` +
              `TRUSTED_ASSOC='["OWNER", "MEMBER", "COLLABORATOR"]'\n` +
              `CONVERGENCE_BREAK_ROUNDS='3'\n` +
              `CONVERGENCE_SIGNAL_CODES='["root-cause-triage","successor-chain","batch-fixes","stem-surface"]'\n` +
              `fleet_row() { printf 'fleet_row: %s\\n' "$*"; }\n` +
              `gh() {\n` +
              `  case "\${1:-}" in\n` +
              `    pr) if [[ "\${2:-}" == 'view' ]]; then\n` +
              `          printf '{"labels":[{"name":"triage"}]}'\n` +
              `        else\n` +
              `          printf '%s\\n' "\${*:2}" >> "\${WORKDIR}/gh-calls"\n` +
              `        fi ;;\n` +
              `    api) if [[ "\${2:-}" == 'user' ]]; then\n` +
              `           printf 'qwen-code-dev-bot'\n` +
              `         else\n` +
              `           printf '%s\\n' "api \${*:2}" >> "\${WORKDIR}/gh-calls"\n` +
              `         fi ;;\n` +
              `    *) printf '%s\\n' "$*" >> "\${WORKDIR}/gh-calls" ;;\n` +
              `  esac\n` +
              `}\n` +
              `${streakBlock.replace(/\n {12}/g, '\n')}` +
              `${parkedDerivation.replace(/\n {12}/g, '\n')}` +
              `SENTINEL=''\n` +
              `for PR in 1; do\n` +
              `${tripBlock.replace(/\n {12}/g, '\n')}\n` +
              `fi\n` +
              `SENTINEL='reached'\ndone\n` +
              `printf '\\nsentinel=%s' "$SENTINEL"`,
          ],
          { encoding: 'utf8' },
        );
        return {
          out,
          parked: !out.includes('sentinel=reached'),
          commentCalls: existsSync(ghCalls)
            ? readFileSync(ghCalls, 'utf8')
            : '',
        };
      };
      // At the bar the candidate parks before dispatch; under it, it is
      // selected normally.
      const atBar = runTrip({ rv: threeSignals });
      expect(atBar.parked).toBe(true);
      expect(atBar.out).toContain('convergence-parked');
      expect(atBar.out).toContain(
        '🧪 DRY-RUN: would post convergence-break notice on #1',
      );
      expect(runTrip({ rv: threeSignals.slice(0, 2) }).parked).toBe(false);
      // The notice carries the UNION of signal codes observed since the
      // boundary — wider than the trailing streak: a round that reset the
      // streak still contributes its code, and the reworded notice claims
      // exactly that.
      const union = runTrip({
        rv: [
          botReview(T(1), 3, ['stem-surface']),
          botReview(T(2), 4, []),
          botReview(T(3), 5, ['root-cause-triage']),
          botReview(T(4), 6, ['root-cause-triage']),
          botReview(T(5), 7, ['root-cause-triage']),
        ],
      });
      expect(union.parked).toBe(true);
      expect(union.out).toContain('(codes: root-cause-triage, stem-surface)');
      // The notice posts once per boundary; a notice already present
      // after the boundary suppresses the repost but not the park. The
      // live-label gate runs outside DRY_RUN, against a stubbed gh whose
      // calls are journaled.
      const fresh = runTrip({ rv: threeSignals, dryRun: 'false' });
      expect(fresh.parked).toBe(true);
      expect(fresh.commentCalls).toContain('comment');
      // A non-takeover PR's notice offers takeover itself: `/takeover stop`
      // is the remove branch's logged no-op without the label, and command
      // comments do not even move the breaker's boundary.
      expect(fresh.commentCalls).toContain('to take it over');
      expect(fresh.commentCalls).not.toContain('stop` to release takeover');
      // Under the label the release lever exists and is advertised.
      const taken = runTrip({
        rv: threeSignals,
        dryRun: 'false',
        takeover: 'true',
      });
      expect(taken.parked).toBe(true);
      expect(taken.commentCalls).toContain('stop` to release takeover');
      expect(taken.commentCalls).not.toContain('to take it over');
      const dedup = runTrip({
        rv: threeSignals,
        dryRun: 'false',
        noticedAt: T(9),
      });
      expect(dedup.parked).toBe(true);
      expect(dedup.commentCalls).not.toContain('comment');
      // The dedup's time filter is not vacuous: a notice OLDER than the
      // boundary (a maintainer response resumed the loop after the first
      // park) must not suppress the fresh notice a re-trip earns — the
      // af-152 promise. Every case above ran the dedup against an EMPTY
      // boundary, where `> $since` cannot be told from "any notice ever".
      const resumed = runTrip({
        rv: [
          botReview(T(3), 5, ['root-cause-triage']),
          botReview(T(4), 6, ['batch-fixes']),
          botReview(T(5), 7, ['root-cause-triage']),
        ],
        ic: [
          {
            user: { login: 'alice' },
            author_association: 'OWNER',
            created_at: T(2),
            body: 'resuming — batch the remaining fixes',
          },
        ],
        dryRun: 'false',
        noticedAt: T(1),
      });
      expect(resumed.parked).toBe(true);
      expect(resumed.commentCalls).toContain('comment');
      // The park HOLD: a clean round (a push-triggered review resets the
      // streak exactly like this) does not release a posted park — the
      // notice holds it until the boundary itself moves, so a re-trip can
      // never park under a stale notice, and the dedup never reposts while
      // the hold stands.
      const held = runTrip({
        rv: [
          botReview(T(1), 3, ['root-cause-triage']),
          botReview(T(2), 4, ['root-cause-triage']),
          botReview(T(3), 5, []),
        ],
        dryRun: 'false',
        noticedAt: T(4),
      });
      expect(held.parked).toBe(true);
      expect(held.commentCalls).not.toContain('comment');
      // …and a trusted-human response after the notice moves the boundary
      // past it, releasing the hold: under the bar the candidate runs.
      const released = runTrip({
        rv: [
          botReview(T(2), 3, ['root-cause-triage']),
          botReview(T(3), 4, ['root-cause-triage']),
        ],
        ic: [
          {
            user: { login: 'alice' },
            author_association: 'OWNER',
            created_at: T(5),
            body: 'looking at it myself',
          },
        ],
        dryRun: 'false',
        noticedAt: T(1),
      });
      expect(released.parked).toBe(false);
      // The codes clause matches its derivation: the union is keyed to
      // CONV_SINCE, so codes observed BEFORE a mid-window maintainer
      // response do not ride the notice posted after the response moved
      // the boundary.
      const spanned = runTrip({
        rv: [
          botReview(T(1), 3, ['root-cause-triage']),
          botReview(T(2), 4, ['root-cause-triage']),
          botReview(T(4), 5, ['batch-fixes']),
          botReview(T(5), 6, ['batch-fixes']),
          botReview(T(6), 7, ['batch-fixes']),
        ],
        ic: [
          {
            user: { login: 'alice' },
            author_association: 'OWNER',
            created_at: T(3),
            body: 'addressed the first cluster',
          },
        ],
      });
      expect(spanned.parked).toBe(true);
      expect(spanned.out).toContain('(codes: batch-fixes)');
      expect(spanned.out).not.toContain('root-cause-triage');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a convergence-parked PR out of the scan stale-base update (#10107)', () => {
    // The verdict derives ABOVE the stale-base section and the update's
    // gate refuses a parked PR beside the conflict park: a base merge into
    // a parked PR re-fires every synchronize-triggered workflow on the new
    // head, and the base-merge round reviews an unchanged diff — its clean
    // marker resets the streak, silently self-lifting the park with zero
    // human activity (af-108's exact hazard). Execute the real read, the
    // real verdict derivation, and the real gate: a tripped streak must
    // suppress the update-branch call, and an untripped one must still
    // update.
    const streakBlock = reviewScanJob.match(
      /\[\[ "\$\{CONVERGENCE_BREAK_ROUNDS\}" =~ [\s\S]*?\|\| CONV_STREAK=0\n/,
    )?.[0];
    expect(streakBlock).toBeTruthy();
    const parkedDerivation = reviewScanJob.match(
      /CONV_PARKED='false'\n {12}if \[\[ "\$\{CONV_STREAK\}" -ge "\$\{CONVERGENCE_BREAK_ROUNDS\}" \]\]; then\n {14}CONV_PARKED='true'\n {12}else[\s\S]*?\n {12}fi\n/,
    )?.[0];
    expect(parkedDerivation).toBeTruthy();
    // The verdict precedes the gate that consumes it.
    expect(reviewScanJob.indexOf("CONV_PARKED='false'")).toBeLessThan(
      reviewScanJob.indexOf('Auto-update a PR that is red ONLY'),
    );
    const staleBaseBlock = reviewScanJob.match(
      /( {12}# Auto-update a PR that is red ONLY because of a stale base[\s\S]*?\n {12}fi\n)\n {12}# Convergence-signal circuit breaker \(#10107\): the park action on/,
    )?.[1];
    expect(staleBaseBlock).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), 'autofix-conv-base-'));
    try {
      const botReview = (at, round) => ({
        user: { login: 'qwen-code-review-bot' },
        submitted_at: at,
        state: 'CHANGES_REQUESTED',
        body: `<!-- qwen-review-ledger ${JSON.stringify({
          v: 1,
          round,
          findings: [],
          rec: ['root-cause-triage'],
        })} -->`,
      });
      const T = (h) => `2026-01-01T0${h}:00:00Z`;
      const runStaleBase = ({ rv, ic = [] }) => {
        writeFileSync(join(dir, 'rv.json'), JSON.stringify(rv));
        writeFileSync(join(dir, 'rc.json'), JSON.stringify([]));
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(ic));
        const ghCalls = join(dir, 'gh-calls');
        if (existsSync(ghCalls)) rmSync(ghCalls);
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -e\nWORKDIR='${dir}'\nREARM_KEY='none'\nPR=1\nREPO='owner/repo'\n` +
              `DRY_RUN='false'\nREVIEW_BOT=qwen-code-review-bot\nAUTOFIX_BOT=qwen-code-dev-bot\n` +
              `TRUSTED_ASSOC='["OWNER", "MEMBER", "COLLABORATOR"]'\n` +
              `CONVERGENCE_BREAK_ROUNDS='3'\n` +
              `CONVERGENCE_SIGNAL_CODES='["root-cause-triage","successor-chain","batch-fixes","stem-surface"]'\n` +
              `CONFLICT_PARKED='false'\nMAIN_HEAD='mainsha'\nPR_HEAD_OID='prheadsha'\n` +
              `CHECKS_JSON='[{"name":"Qwen Code CI","workflowName":"Qwen Code CI","conclusion":"FAILURE"}]'\n` +
              `MAIN_GREEN_CHECKS='["Qwen Code CI"]'\n` +
              `BASE_UPDATE_CUTOFF='2025-12-31T00:00:00Z'\n` +
              `fleet_row() { :; }\n` +
              `gh() {\n` +
              `  case "\${1:-}" in\n` +
              `    pr) printf '%s\\n' "\${*:2}" >> "\${WORKDIR}/gh-calls" ;;\n` +
              `    api) if [[ "\${2:-}" == 'user' ]]; then\n` +
              `           printf 'qwen-code-dev-bot'\n` +
              `         elif [[ "$*" == *'/compare/'* ]]; then\n` +
              `           printf 'behind'\n` +
              `         else\n` +
              `           printf '%s\\n' "api \${*:2}" >> "\${WORKDIR}/gh-calls"\n` +
              `         fi ;;\n` +
              `  esac\n` +
              `}\n` +
              `${streakBlock.replace(/\n {12}/g, '\n')}` +
              `${parkedDerivation.replace(/\n {12}/g, '\n')}` +
              `SENTINEL=''\n` +
              `for PR in 1; do\n` +
              `${staleBaseBlock.replace(/^ {12}/gm, '')}\n` +
              `SENTINEL='reached'\ndone\n` +
              `printf '\\nCONV_PARKED=%s sentinel=%s' "$CONV_PARKED" "$SENTINEL"`,
          ],
          { encoding: 'utf8' },
        );
        const last = out.split('\n').at(-1);
        return {
          parked: /CONV_PARKED=true/.test(last),
          fellThrough: /sentinel=reached/.test(last),
          calls: existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8') : '',
        };
      };
      // Tripped: the verdict parks and the stale-base gate refuses the head
      // move — no update-branch call, no base-updated marker.
      const parked = runStaleBase({
        rv: [botReview(T(1), 3), botReview(T(2), 4), botReview(T(3), 5)],
      });
      expect(parked.parked).toBe(true);
      expect(parked.fellThrough).toBe(true);
      expect(parked.calls).not.toContain('update-branch');
      expect(parked.calls).not.toContain('autofix-base-updated');
      // Untripped: the SAME red-on-PR/green-on-main/behind state updates
      // the base as before — the guard suppresses only the parked case.
      const unparked = runStaleBase({ rv: [] });
      expect(unparked.parked).toBe(false);
      expect(unparked.fellThrough).toBe(false);
      expect(unparked.calls).toContain('update-branch');
      // The park HOLD reaches the gate too: a clean round after a posted
      // notice resets the streak but does not release the park.
      const held = runStaleBase({
        rv: [
          botReview(T(1), 3),
          botReview(T(2), 4),
          {
            user: { login: 'qwen-code-review-bot' },
            submitted_at: T(3),
            state: 'COMMENTED',
            body: `<!-- qwen-review-ledger ${JSON.stringify({
              v: 1,
              round: 5,
              findings: [],
            })} -->`,
          },
        ],
        ic: [
          {
            user: { login: 'qwen-code-dev-bot' },
            created_at: T(9),
            body: '<!-- autofix-convergence-break --> notice',
          },
        ],
      });
      expect(held.parked).toBe(true);
      expect(held.fellThrough).toBe(true);
      expect(held.calls).not.toContain('update-branch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a convergence-parked PR out of the report stale-base retry (#10122)', () => {
    // The report step's stale-base retry is a sibling wake leg the scan's
    // CONV_PARKED cannot cover: that reading is scan-local, and the
    // report's inputs froze at prepare time — a PR parked AFTER prepare
    // would merge main in here on a failed round, and the base-merge
    // round's clean marker would reset the streak, self-lifting the park
    // with zero human activity. The guard re-derives the scan gate's
    // reading over fresh fetches (the lockstep pin covers the programs);
    // execute the real block.
    const retryBlock = reviewAddressReportStep.match(
      /STALE_BASE_RETRY=false\n[\s\S]*?\n {16}fi\n/,
    )?.[0];
    expect(retryBlock).toBeTruthy();
    // Wiring: the guard runs inside the conflict skip and BEFORE the
    // merge attempt it guards.
    expect(retryBlock.indexOf('CONV_PARKED_R')).toBeLessThan(
      retryBlock.indexOf('update-branch'),
    );
    const dir = mkdtempSync(join(tmpdir(), 'autofix-conv-report-'));
    try {
      const botReview = (at, round, rec = ['root-cause-triage']) => ({
        user: { login: 'qwen-code-review-bot' },
        submitted_at: at,
        state: 'CHANGES_REQUESTED',
        body: `<!-- qwen-review-ledger ${JSON.stringify({
          v: 1,
          round,
          findings: [],
          ...(rec ? { rec } : {}),
        })} -->`,
      });
      const T = (h) => `2026-01-01T0${h}:00:00Z`;
      const runRetry = ({
        rv,
        ic = [],
        verdict = 'sound',
        shellOpts = 'set -e',
        fetchFail = false,
      }) => {
        writeFileSync(join(dir, 'rv.fixture.json'), JSON.stringify(rv));
        writeFileSync(join(dir, 'rc.fixture.json'), JSON.stringify([]));
        writeFileSync(join(dir, 'ic.fixture.json'), JSON.stringify(ic));
        const ghCalls = join(dir, 'gh-calls');
        if (existsSync(ghCalls)) rmSync(ghCalls);
        const out = execFileSync(
          'bash',
          [
            '-c',
            `${shellOpts}\nWORKDIR='${dir}'\nREPO='example-owner/example-repo'\nPR=1\n` +
              `FETCH_FAIL='${fetchFail}'\n` +
              `DEFAULT_BRANCH='main'\nAUDIT_VERDICT='${verdict}'\nREPORT_HEAD='reportheadsha'\n` +
              `REVIEW_BOT=qwen-code-review-bot\nAUTOFIX_BOT=qwen-code-dev-bot\n` +
              `TRUSTED_ASSOC='["OWNER", "MEMBER", "COLLABORATOR"]'\n` +
              `CONVERGENCE_BREAK_ROUNDS='3'\n` +
              `CONVERGENCE_SIGNAL_CODES='["root-cause-triage","successor-chain","batch-fixes","stem-surface"]'\n` +
              `gh() {\n` +
              `  case "\${1:-}" in\n` +
              `    api)\n` +
              `      if [[ "$*" == *'update-branch'* ]]; then\n` +
              `        printf '%s\\n' "api \${*:2}" >> "\${WORKDIR}/gh-calls"\n` +
              `      elif [[ "\${FETCH_FAIL}" == 'true' ]] && [[ "$*" == *'/pulls/1/reviews'* || "$*" == *'/pulls/1/comments'* || "$*" == *'/issues/1/comments'* ]]; then\n` +
              `        return 1\n` +
              `      elif [[ "$*" == *'/pulls/1/reviews'* ]]; then\n` +
              `        cat "\${WORKDIR}/rv.fixture.json"\n` +
              `      elif [[ "$*" == *'/pulls/1/comments'* ]]; then\n` +
              `        cat "\${WORKDIR}/rc.fixture.json"\n` +
              `      elif [[ "$*" == *'/issues/1/comments'* ]]; then\n` +
              `        cat "\${WORKDIR}/ic.fixture.json"\n` +
              `      elif [[ "$*" == *'/compare/'* ]]; then\n` +
              `        printf 'behind'\n` +
              `      elif [[ "$*" == *'/commits/'* ]]; then\n` +
              `        printf 'mainsha'\n` +
              `      fi ;;\n` +
              `  esac\n` +
              `}\n` +
              `${retryBlock.replace(/^ {16}/gm, '')}\n` +
              `printf '\\nSTALE_BASE_RETRY=%s' "$STALE_BASE_RETRY"`,
          ],
          { encoding: 'utf8' },
        );
        return {
          out,
          stale: /STALE_BASE_RETRY=true/.test(out.split('\n').at(-1)),
          calls: existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8') : '',
        };
      };
      // The finding's scenario arm: the round fails its gate, the streak
      // is tripped, the PR compares behind — NO merge. The comparator arm
      // (a conflict verdict) skips the whole leg, guard included.
      const parked = runRetry({
        rv: [botReview(T(1), 3), botReview(T(2), 4), botReview(T(3), 5)],
      });
      expect(parked.calls).not.toContain('update-branch');
      expect(parked.stale).toBe(false);
      expect(parked.out).toContain('convergence-parked');
      const conflict = runRetry({ rv: [], verdict: 'conflict' });
      expect(conflict.calls).toBe('');
      expect(conflict.stale).toBe(false);
      // The park HOLD reaches the report leg too: a clean round after a
      // posted notice does not release it.
      const held = runRetry({
        rv: [botReview(T(1), 3), botReview(T(2), 4), botReview(T(3), 5, null)],
        ic: [
          {
            user: { login: 'qwen-code-dev-bot' },
            created_at: T(9),
            body: '<!-- autofix-convergence-break --> notice',
          },
        ],
      });
      expect(held.calls).not.toContain('update-branch');
      expect(held.stale).toBe(false);
      // A trusted-human response after the signals moves the boundary —
      // the retry merges main exactly as before the guard.
      const resumed = runRetry({
        rv: [botReview(T(1), 3), botReview(T(2), 4), botReview(T(3), 5)],
        ic: [
          {
            user: { login: 'alice' },
            author_association: 'OWNER',
            created_at: T(6),
            body: 'on it',
          },
        ],
      });
      expect(resumed.calls).toContain('update-branch');
      expect(resumed.stale).toBe(true);
      // Untripped: the merge attempt happens as before.
      const clean = runRetry({ rv: [] });
      expect(clean.calls).toContain('update-branch');
      expect(clean.stale).toBe(true);
      // R3-8's witness, executed under the step shell's production
      // semantics: a transient gh failure of the guard's three fresh
      // fetches must NOT abort the report step under -eo pipefail — the
      // errexit-exempt fetches let the block run to completion (the report
      // comment and eval marker still post), and the merge gate fails
      // CLOSED on the unreadable park state: no update-branch.
      const fetchFailed = runRetry({
        rv: [],
        fetchFail: true,
        shellOpts: 'set -eo pipefail',
      });
      expect(fetchFailed.out).toContain('STALE_BASE_RETRY=false');
      expect(fetchFailed.calls).not.toContain('update-branch');
      expect(fetchFailed.out).toContain('fail closed');
      // Comparator under the same shell: healthy fetches still merge.
      const healthyPipefail = runRetry({
        rv: [],
        shellOpts: 'set -eo pipefail',
      });
      expect(healthyPipefail.calls).toContain('update-branch');
      expect(healthyPipefail.stale).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parks a feedback-idle PR visibly — the park action outranks the idle fast-path (#10122)', () => {
    // The verdict derives above the idle fast-path, and the park ACTION
    // must too: a parked PR whose signal rounds all sit at or below the
    // eval watermark IS the idle case, and the notice and fleet row this
    // action writes are the park's only visible escalation — below the
    // fast-path the idle `continue` would fire first and the park would
    // go invisible (the fleet says 'idle', the notice never posts). Run
    // the production order: verdict, park action, idle fast-path.
    expect(reviewScanJob.indexOf('convergence park active')).toBeLessThan(
      reviewScanJob.indexOf('fleet_row "${PR}" \'idle\''),
    );
    const streakBlock = reviewScanJob.match(
      /\[\[ "\$\{CONVERGENCE_BREAK_ROUNDS\}" =~ [\s\S]*?\|\| CONV_STREAK=0\n/,
    )?.[0];
    const parkedDerivation = reviewScanJob.match(
      /CONV_PARKED='false'\n {12}if[\s\S]*?\n {12}fi\n/,
    )?.[0];
    const tripBlock = reviewScanJob.match(
      /if \[\[ "\$\{CONV_PARKED\}" == 'true' \]\]; then\n[\s\S]*?\n {14}continue\n/,
    )?.[0];
    const idleBlock = reviewScanJob.match(
      /N_FAILED_CHECKS="\$\(jq --arg wm[\s\S]*?\n {14}continue\n {12}fi\n/,
    )?.[0];
    expect(
      streakBlock && parkedDerivation && tripBlock && idleBlock,
    ).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), 'autofix-conv-idle-'));
    try {
      const botReview = (at, round) => ({
        user: { login: 'qwen-code-review-bot' },
        submitted_at: at,
        state: 'CHANGES_REQUESTED',
        body: `<!-- qwen-review-ledger ${JSON.stringify({
          v: 1,
          round,
          findings: [],
          rec: ['root-cause-triage'],
        })} -->`,
      });
      const T = (h) => `2026-01-01T0${h}:00:00Z`;
      const runIdleRace = ({ rv, ic = [] }) => {
        writeFileSync(join(dir, 'rv.json'), JSON.stringify(rv));
        writeFileSync(join(dir, 'rc.json'), JSON.stringify([]));
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(ic));
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -e\nWORKDIR='${dir}'\nREARM_KEY='none'\nPR=1\nREPO='owner/repo'\n` +
              `DRY_RUN='true'\nSKIP_LABEL='autofix/skip'\n` +
              `RETRY_COMMAND='@qwen-code /retry'\nTAKEOVER_COMMAND='@qwen-code /takeover'\n` +
              `HAS_TAKEOVER='false'\nROUND='1'\nEFF_MAX_ROUNDS='6'\n` +
              `EFF_WM='2026-01-01T08:00:00Z'\nCHECKS_JSON='[]'\n` +
              `PR_META='{"headRefOid":"h1"}'\nRED_HEAD='h1'\n` +
              `REVIEW_BOT=qwen-code-review-bot\nAUTOFIX_BOT=qwen-code-dev-bot\n` +
              `TRUSTED_ASSOC='["OWNER", "MEMBER", "COLLABORATOR"]'\n` +
              `CONVERGENCE_BREAK_ROUNDS='3'\n` +
              `CONVERGENCE_SIGNAL_CODES='["root-cause-triage","successor-chain","batch-fixes","stem-surface"]'\n` +
              `fleet_row() { printf 'fleet_row: %s\\n' "$*"; }\n` +
              `gh() {\n` +
              `  if [[ "\${1:-}" == 'pr' && "$*" == *'mergeable'* ]]; then\n` +
              `    printf 'MERGEABLE'\n` +
              `  else\n` +
              `    printf '{"labels":[]}'\n` +
              `  fi\n` +
              `}\n` +
              `${streakBlock.replace(/\n {12}/g, '\n')}` +
              `${parkedDerivation.replace(/\n {12}/g, '\n')}` +
              `SENTINEL=''\n` +
              `for PR in 1; do\n` +
              `${tripBlock.replace(/\n {12}/g, '\n')}\n` +
              `fi\n` +
              `${idleBlock.replace(/^ {12}/gm, '')}\n` +
              `SENTINEL='reached'\ndone\n` +
              `printf '\\nsentinel=%s' "$SENTINEL"`,
          ],
          { encoding: 'utf8' },
        );
        return out;
      };
      // Three signal rounds fully consumed by the eval watermark and no
      // new feedback: the idle case. The park still acts — notice and
      // fleet row post, and the candidate spends no dispatch.
      const parked = runIdleRace({
        rv: [botReview(T(1), 3), botReview(T(2), 4), botReview(T(3), 5)],
      });
      expect(parked).not.toContain('sentinel=reached');
      expect(parked).toContain('convergence-parked');
      expect(parked).toContain(
        '🧪 DRY-RUN: would post convergence-break notice on #1',
      );
      // Under the bar the same idle PR idles as before.
      const idle = runIdleRace({
        rv: [botReview(T(1), 3), botReview(T(2), 4)],
      });
      expect(idle).toContain('fleet_row: 1 idle');
      expect(idle).not.toContain('convergence-break notice');
      // …and a non-idle unparked candidate still falls through to dispatch.
      const selected = runIdleRace({
        rv: [
          botReview(T(1), 3),
          botReview(T(2), 4),
          {
            user: { login: 'alice' },
            author_association: 'MEMBER',
            submitted_at: T(9),
            state: 'COMMENTED',
            body: 'fresh feedback above the watermark',
          },
        ],
      });
      expect(selected).toContain('sentinel=reached');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mirrors the convergence breaker live in prepare, discarding without comment (#10107)', () => {
    // A target can be emitted moments before the tripping review lands (the
    // review's own submitted trigger routes a round for exactly that
    // review), so the leg re-derives the scan gate's reading and idles via
    // STALE — no agent run, no marker, no comment; the notice stays the
    // scan's job. Execute the real mirror block.
    const mirrorBlock = prepareBranchAndFeedbackStep.match(
      /# Convergence-break mirror[\s\S]*?\n {10}fi\n/,
    )?.[0];
    expect(mirrorBlock).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), 'autofix-conv-mirror-'));
    try {
      const botReview = (at, round) => ({
        user: { login: 'qwen-code-review-bot' },
        submitted_at: at,
        state: 'CHANGES_REQUESTED',
        body: `<!-- qwen-review-ledger ${JSON.stringify({
          v: 1,
          round,
          findings: [],
          rec: ['batch-fixes'],
        })} -->`,
      });
      const staleOf = ({
        rv = [],
        rc = [],
        ic = [],
        stale = 'false',
        rearmKey = 'none',
        rounds = '3',
      }) => {
        writeFileSync(join(dir, 'rv.json'), JSON.stringify(rv));
        writeFileSync(join(dir, 'rc.json'), JSON.stringify(rc));
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(ic));
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -e\nWORKDIR='${dir}'\nLIVE_REARM_KEY='${rearmKey}'\nSTALE='${stale}'\n` +
              `REVIEW_BOT=qwen-code-review-bot\nAUTOFIX_BOT=qwen-code-dev-bot\n` +
              `TRUSTED_ASSOC='["OWNER", "MEMBER", "COLLABORATOR"]'\n` +
              `CONVERGENCE_BREAK_ROUNDS='${rounds}'\n` +
              `CONVERGENCE_SIGNAL_CODES='["root-cause-triage","successor-chain","batch-fixes","stem-surface"]'\n` +
              `${mirrorBlock.replace(/\n {10}/g, '\n')}\nprintf '\\n%s' "$STALE"`,
          ],
          { encoding: 'utf8' },
        );
        return {
          stale: out.trim().split('\n').pop(),
          parked:
            out.includes('convergence break pending') ||
            out.includes('convergence park holds'),
        };
      };
      const T = (h) => `2026-01-01T0${h}:00:00Z`;
      const threeSignals = [
        botReview(T(1), 3),
        botReview(T(2), 4),
        botReview(T(3), 5),
      ];
      // The breaker holds → the leg discards, and says why.
      expect(staleOf({ rv: threeSignals })).toEqual({
        stale: 'true',
        parked: true,
      });
      // Under the bar → the leg runs.
      expect(staleOf({ rv: threeSignals.slice(0, 2) })).toEqual({
        stale: 'false',
        parked: false,
      });
      // A trusted-human response since the streak → resumed.
      expect(
        staleOf({
          rv: threeSignals,
          ic: [
            {
              user: { login: 'alice' },
              author_association: 'MEMBER',
              created_at: T(4),
              body: 'batching these myself',
            },
          ],
        }),
      ).toEqual({ stale: 'false', parked: false });
      // An already-stale leg is not re-derived (the block never unsets it).
      expect(staleOf({ rv: threeSignals, stale: 'true' }).stale).toBe('true');
      // The mirror's window-key wiring is the scan harness's rearmKey case:
      // a re-armed window counts only signals after the new key — a fresh
      // runway, not a silent discard of the leg the scan still allows.
      expect(staleOf({ rv: threeSignals, rearmKey: T(2) })).toEqual({
        stale: 'false',
        parked: false,
      });
      // The mirror's malformed-knob fallback matches the scan's (the scan
      // side's is pinned by the 'not-a-number' case above): with a garbage
      // repo var the mirror must park at the SAME threshold, or it burns an
      // agent round the scan already refused.
      expect(staleOf({ rv: threeSignals, rounds: 'garbage' })).toEqual({
        stale: 'true',
        parked: true,
      });
      // The park HOLD rides along: a posted notice newer than the boundary
      // keeps the leg STALE after a clean round reset the streak — a target
      // dispatched before the clean round must not land on a PR the scan
      // still holds parked.
      expect(
        staleOf({
          rv: [
            botReview(T(1), 3),
            botReview(T(2), 4),
            {
              user: { login: 'qwen-code-review-bot' },
              submitted_at: T(3),
              state: 'COMMENTED',
              body: `<!-- qwen-review-ledger ${JSON.stringify({
                v: 1,
                round: 5,
                findings: [],
              })} -->`,
            },
          ],
          ic: [
            {
              user: { login: 'qwen-code-dev-bot' },
              created_at: T(9),
              body: '<!-- autofix-convergence-break --> notice',
            },
          ],
        }),
      ).toEqual({ stale: 'true', parked: true });
      // …until a trusted-human response moves the boundary past the notice:
      // the hold releases with the park.
      expect(
        staleOf({
          rv: [botReview(T(1), 3)],
          ic: [
            {
              user: { login: 'qwen-code-dev-bot' },
              created_at: T(1),
              body: '<!-- autofix-convergence-break --> notice',
            },
            {
              user: { login: 'alice' },
              author_association: 'OWNER',
              created_at: T(5),
              body: 'resuming',
            },
          ],
        }),
      ).toEqual({ stale: 'false', parked: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins the convergence signal codes inside the review CLI vocabulary, and the two gates in lockstep (#10107)', () => {
    // The vocabulary is a CONTRACT owned by the review CLI: the workflow
    // wires actions to codes the marker publishes, so a workflow code the
    // CLI can never emit is a breaker that can never trip, and a renamed
    // CLI code silently disarms it. Pin membership on both ends, and the
    // deliberate absence of the exit code.
    const codesEnv = workflow.match(
      /CONVERGENCE_SIGNAL_CODES: '(\[[^\n]*\])'/,
    )?.[1];
    expect(codesEnv).toBeTruthy();
    const signalCodes = JSON.parse(codesEnv);
    expect(signalCodes.length).toBeGreaterThan(0);
    const convergenceTs = readFileSync(
      'packages/cli/src/commands/review/lib/convergence.ts',
      'utf8',
    );
    const vocab = convergenceTs
      .match(/RECOMMENDATION_CODES = \[([\s\S]*?)\] as const/)?.[1]
      .match(/'([a-z-]+)'/g)
      .map((c) => c.replaceAll("'", ''));
    expect(vocab).toBeTruthy();
    for (const code of signalCodes) {
      expect(vocab).toContain(code);
    }
    // …and the converse: every divergence code the CLI can emit is wired —
    // the vocabulary minus the ONE documented exit code. A code the CLI
    // emits that the gate never counts takes the streak reduce's else-0
    // branch and RESETS an accumulated streak instead of extending it.
    for (const code of vocab) {
      if (code === 'land-and-defer') continue;
      expect(signalCodes).toContain(code);
    }
    // 'land-and-defer' means "this loop can end by merging" — pausing on it
    // would park exactly the PR a human should merge.
    expect(vocab).toContain('land-and-defer');
    expect(signalCodes).not.toContain('land-and-defer');
    // The marker really publishes the field the gates read.
    const ledgerTs = readFileSync(
      'packages/cli/src/commands/review/lib/ledger.ts',
      'utf8',
    );
    expect(ledgerTs).toContain('payload.rec = rec');
    // Lockstep: the scan gate and the prepare mirror must read the SAME
    // streak and the SAME boundary, or one side burns rounds the other
    // refused. The jq programs reference only their own --arg names, so
    // the two sides' programs must be verbatim-identical modulo
    // indentation; only the shell variable names around them differ.
    // A program opens as `--arg… "${VAR}" '` + newline and contains no
    // single quote of its own, so the next `'` closes it.
    // Per-line, not whole-string, normalization: it absorbs the scan/mirror
    // indentation difference but preserves whitespace INSIDE jq string
    // literals — the machine-marker exclusion regex ends in a load-bearing
    // trailing space, and a one-sided literal edit there must fail the pin
    // instead of normalizing into it.
    const jqProgramsOf = (block) =>
      [...block.matchAll(/" '\n([\s\S]+?)'/g)].map((m) =>
        m[1]
          .split('\n')
          .map((line) => line.trimStart())
          .join(' ')
          .trim(),
      );
    const scanBlock = reviewScanJob.match(
      /\[\[ "\$\{CONVERGENCE_BREAK_ROUNDS\}" =~ [\s\S]*?\|\| CONV_STREAK=0\n/,
    )?.[0];
    const mirrorBlock = prepareBranchAndFeedbackStep.match(
      /# Convergence-break mirror[\s\S]*?\n {10}fi\n/,
    )?.[0];
    const reportBlock = reviewAddressReportStep.match(
      /\[\[ "\$\{CONVERGENCE_BREAK_ROUNDS\}" =~ [\s\S]*?\|\| CONV_STREAK_R=0\n/,
    )?.[0];
    expect(reportBlock).toBeTruthy();
    const scanPrograms = jqProgramsOf(scanBlock);
    // Two programs each: the human-activity boundary and the streak.
    expect(scanPrograms).toHaveLength(2);
    // Three sites run the SAME programs: the scan gate, the prepare mirror
    // (which also carries the park hold's census as a third program), and
    // the report step's stale-base guard.
    const mirrorPrograms = jqProgramsOf(mirrorBlock);
    expect(mirrorPrograms.slice(0, 2)).toEqual(scanPrograms);
    expect(jqProgramsOf(reportBlock)).toEqual(scanPrograms);
    // The hold census is one program in the three lockstepped sites.
    const scanParkBlock = reviewScanJob.match(
      /CONV_PARKED='false'\n {12}if[\s\S]*?\n {12}fi\n/,
    )?.[0];
    expect(scanParkBlock).toBeTruthy();
    const reportParkBlock = reviewAddressReportStep.match(
      /if \[\[ "\$\{CONV_STREAK_R\}" -ge "\$\{CONVERGENCE_BREAK_ROUNDS\}" \]\]; then\n[\s\S]*?\n {18}fi\n/,
    )?.[0];
    expect(reportParkBlock).toBeTruthy();
    const censusPrograms = jqProgramsOf(scanParkBlock);
    expect(censusPrograms).toHaveLength(1);
    expect(mirrorPrograms[2]).toEqual(censusPrograms[0]);
    expect(jqProgramsOf(reportParkBlock)).toEqual(censusPrograms);
    // Witness that the pin now sees a one-sided literal edit: a single extra
    // space inside ONE side's exclusion regex (its trailing space is
    // load-bearing) normalized away under the old whole-string collapse.
    const mutatedScanBlock = scanBlock.replace(
      'qwen-review-ack) ',
      'qwen-review-ack)  ',
    );
    expect(mutatedScanBlock).not.toEqual(scanBlock);
    expect(jqProgramsOf(mutatedScanBlock)).not.toEqual(scanPrograms);
    // The design pointers resolve.
    expect(designDoc).toContain('<a id="af-151"></a>');
    expect(designDoc).toContain('<a id="af-152"></a>');
    expect(designDoc).toContain('<a id="af-153"></a>');
    expect(designDoc).toContain('<a id="af-154"></a>');
  });

  it('a conflict round parks quietly — no stale-base merge in its report', () => {
    // The conflict round's own stale-base retry would re-fire every
    // synchronize-triggered workflow on the new head; those loop-generated
    // checks complete after the conflict marker the same report posts —
    // waking the very park it establishes. The retry is gated on the
    // verdict, BEFORE any compare/update-branch call.
    const guard = reviewAddressReportStep.indexOf(
      'if [[ "${AUDIT_VERDICT:-}" != \'conflict\' ]]; then',
    );
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(
      reviewAddressReportStep.indexOf(
        'gh api -X PUT "repos/${REPO}/pulls/${PR}/update-branch"',
      ),
    );
  });

  it('launches both gates through pinned, allowlisted clean children', () => {
    // BASH_ENV is sourced at bash STARTUP, before the body's line 1 — the
    // steps pin it (and the SHELLOPTS option-import channel) empty at step
    // level, which outranks any $GITHUB_ENV plant; the gate itself then
    // runs through the workflow's env -i clean-child pattern, so its bash
    // inherits nothing at all (enumerating plants is the failure mode the
    // verdict pipeline kept hitting). LD_* load at startup the same way, so
    // they are pinned empty at step level too — an in-body unset cannot
    // unload a library already mapped into the parent running the digest
    // check, and a bare unset is itself a BASH_FUNC shadow target (R6-2,
    // R8-1) — and RUNNER_TEMP/WORKDIR/BRANCH steer that digest check and
    // the child's tree, so they are pinned from trusted expression context
    // too (R6-3). CI reaches the child's `CI="${CI:-true}"` expansion from
    // the step environment, and `:-true` only covers an UNSET CI — a
    // $GITHUB_ENV plant of CI=false survives the expansion and inverts the
    // gate's CI semantics — so CI is pinned at step level too (R1-1).
    // HOME reaches the child's allowlist from the step environment, and
    // npm resolves its userconfig from HOME — a planted HOME's .npmrc
    // script-shell wraps every verdict-determining `npm run`, so a red
    // branch reports green; HOME is pinned from the stage-time capture
    // (R8-3).
    for (const step of [verificationGateSteps[1], repairVerificationGateStep]) {
      expect(step).toContain("BASH_ENV: ''");
      expect(step).toContain("SHELLOPTS: ''");
      expect(step).toContain("LD_PRELOAD: ''");
      expect(step).toContain("LD_AUDIT: ''");
      expect(step).toContain("LD_LIBRARY_PATH: ''");
      expect(step).toContain("RUNNER_TEMP: '${{ runner.temp }}'");
      expect(step).toContain(
        "WORKDIR: '/tmp/autofix-review-${{ matrix.target.pr }}'",
      );
      expect(step).toContain("BRANCH: '${{ matrix.target.branch }}'");
      expect(step).toContain("CI: 'true'");
      expect(step).toContain("HOME: '${{ steps.stage.outputs.trusted_home }}'");
      expect(step).toContain('/usr/bin/env -i');
      expect(step).toContain(
        'bash --norc "${RUNNER_TEMP}/run-autofix-review-verification.sh"',
      );
      // The gate re-declares the variables it needs inside the child.
      expect(step).toContain('KISS_AUDIT="${KISS_AUDIT:-false}"');
      expect(step).toContain(
        'FOOTPRINT_ENFORCE="${FOOTPRINT_ENFORCE:-advisory}"',
      );
      expect(step).toContain('SELF_REVIEW_ARM="${SELF_REVIEW_ARM:-off}"');
    }
    // The review stage step records HOME before any branch code runs — the
    // trusted_path doctrine — and only it: the issue job's stage has no
    // gate child re-injecting HOME.
    expect(workflow.match(/trusted_home=\$\{HOME\}/g) ?? []).toHaveLength(1);
  });
});

describe('review-address: regression accounting (af-157)', () => {
  // The loop had no notion of a regression at all: the consecutive-failure
  // brake counts "rounds that pushed nothing", so a round that pushed a fix
  // and turned CI red counted as a SUCCESS and reset the counter. The gate
  // cannot close this — it runs `--changed` tests for the touched workspaces
  // and defers full regression to the PR's own CI, whose verdict does not
  // exist until long after the job ended. So the charge is measured on the
  // NEXT round, from markers, and these tests run the real block.
  const script = prepareBranchAndFeedbackStep
    .match(
      /# ---- regression accounting[\s\S]*?echo "regressed_round=\$\{REGRESSED_ROUND\}" >> "\$\{GITHUB_OUTPUT\}"\n/,
    )?.[0]
    ?.replace(/^ {10}/gm, '');
  it('extracts the block it tests', () => {
    expect(script).toBeTruthy();
  });

  it('excludes every loop-owned lane from the head-state classifiers, by name', () => {
    // R27-23: a lane the loop owns but the exclusion omits attaches its
    // check runs to the same PR head, so the charge classifier reads the
    // loop's OWN red as the round's regression (and the wake classifiers
    // wake on it). The list lives in ONE env entry every classifier
    // references — a hand-copied list per site drifts.
    const expected = [
      'Qwen Autofix',
      '🧐 Qwen Pull Request Review',
      'Qwen CI Failure Patrol',
      'Qwen Autofix Fork Bridge',
      'Qwen Autofix Fork Signal',
      'Qwen Triage',
      'Qwen Triage Finalize',
      'PR self-report label',
      'Qwen PR Safety Precheck',
      'Comment Attachment Guard',
      'PR Asset Branch Cleanup',
    ];
    const lanes = JSON.parse(loopOwnedLanesJson);
    expect([...lanes].sort()).toEqual([...expected].sort());
    // …every listed name is a real workflow's `name:` line, or a rename
    // leaves the exclusion matching nothing while the suite is green.
    const workflowNames = readdirSync('.github/workflows')
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      .map(
        (f) =>
          readFileSync(join('.github/workflows', f), 'utf8').match(
            /^name:\s*'([^']+)'/m,
          )?.[1] ??
          readFileSync(join('.github/workflows', f), 'utf8').match(
            /^name:\s*"?([^"\n]+)"?/m,
          )?.[1],
      );
    for (const n of lanes) expect(workflowNames).toContain(n);
    // …and every head-state classifier references the shared list —
    // charge (review-address) and both wake sites (review-address,
    // review-scan) — with no literal copy surviving beside it.
    const uses = workflow.match(/IN\(\$looplanes\[\]\)/g) ?? [];
    expect(uses.length).toBe(3);
    expect(workflow).not.toMatch(/IN\("Qwen Autofix"/);
    expect(workflow).not.toMatch(/IN\('Qwen Autofix'/);
  });

  const HEAD = 'a'.repeat(40);
  const OTHER = 'b'.repeat(40);
  const run = ({
    checks,
    comments = [],
    checkedOutHead = HEAD,
    // The commit the rollup describes (headRefOid read with the rollup).
    checksHead = HEAD,
    window = 'w1',
    // The live re-arm key prepare computed: defaults to the run's window
    // (the ordinary case); a supersede-exempt conflict round can still run
    // under a stale matrix window.
    liveKey = window,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'af148-'));
    try {
      writeFileSync(join(dir, 'checks.json'), JSON.stringify(checks));
      writeFileSync(join(dir, 'ic.json'), JSON.stringify(comments));
      const outFile = join(dir, 'out');
      writeFileSync(outFile, '');
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\nWORKDIR=${JSON.stringify(dir)}\nAUTOFIX_BOT=qwen-code-dev-bot\nDISPATCH_STATUS_CONTEXT='qwen-autofix/dispatch-pending'\nCHECKED_OUT_HEAD='${checkedOutHead}'\nROLLUP_HEAD='${checksHead}'\nWINDOW='${window}'\nLIVE_REARM_KEY='${liveKey}'\nLOOP_OWNED_LANES=${JSON.stringify(loopOwnedLanesJson)}\nPR=1\nGITHUB_OUTPUT=${JSON.stringify(outFile)}\n${script}`,
        ],
        { encoding: 'utf8' },
      );
      const out = readFileSync(outFile, 'utf8');
      return {
        state: out.match(/check_state=(\S*)/)?.[1] ?? '',
        regressed: out.match(/regressed_round=(\S*)/)?.[1] ?? '',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const pushMarker = ({
    round = 3,
    head = HEAD,
    pre = 'green',
    key = 'w1',
  }) => [
    {
      user: { login: 'qwen-code-dev-bot' },
      created_at: '2026-01-01T00:00:00Z',
      body: `report\n<!-- autofix-push round=${round} head=${head} pre=${pre} key=${key} -->`,
    },
  ];
  const RED = [
    {
      name: 'Test',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      workflowName: 'Qwen Code CI',
    },
  ];
  const GREEN = [
    {
      name: 'Test',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      workflowName: 'Qwen Code CI',
    },
  ];

  it('classifies the head state the marker records', () => {
    expect(run({ checks: GREEN }).state).toBe('green');
    expect(run({ checks: RED }).state).toBe('red');
    // A check still RUNNING is not green: a round pushing while CI is
    // mid-flight must never be able to claim the head was clean, or a
    // pre-existing failure that had not landed yet gets charged to it.
    expect(
      run({
        checks: [{ name: 'Test', status: 'IN_PROGRESS', conclusion: null }],
      }).state,
    ).toBe('pending');
    expect(
      run({
        checks: [
          { __typename: 'StatusContext', context: 'dco', state: 'PENDING' },
        ],
      }).state,
    ).toBe('pending');
    // No checks at all is unknown, never green.
    expect(run({ checks: [] }).state).toBe('none');
    // The loop's OWN dispatch-pending commit status is a StatusContext with
    // no workflowName: excluded by its exact context value, so a head
    // carrying nothing but the loop's stamp is still unknown, while a
    // third-party status (dco above) keeps counting.
    expect(
      run({
        checks: [
          {
            __typename: 'StatusContext',
            context: 'qwen-autofix/dispatch-pending',
            state: 'SUCCESS',
          },
        ],
      }).state,
    ).toBe('none');
    expect(
      run({
        checks: [
          {
            __typename: 'StatusContext',
            context: 'qwen-autofix/dispatch-pending',
            state: 'PENDING',
          },
          ...GREEN,
        ],
      }).state,
    ).toBe('green');
    // A check with no verdict — a required context that never reported, a
    // stale one, a run that never started — is pending, never green.
    for (const check of [
      { __typename: 'StatusContext', context: 'required', state: 'EXPECTED' },
      { name: 'a', status: 'COMPLETED', conclusion: 'STALE' },
      { name: 'a', status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' },
    ]) {
      expect(run({ checks: [check, ...GREEN] }).state).toBe('pending');
    }
    // GREEN is an allowlist, never the fall-through: a conclusion this
    // classifier does not recognise — a state GitHub adds later, or one
    // it never enumerated — reads as pending, so it can never mint the
    // charge-enabling premise on its own. The recognised passing states
    // stay green, or the mechanism would never charge anything.
    for (const conclusion of ['SUCCESS', 'NEUTRAL', 'SKIPPED']) {
      expect(
        run({ checks: [{ name: 'a', status: 'COMPLETED', conclusion }] }).state,
      ).toBe('green');
    }
    // A check still in flight is pending even when it carries a conclusion
    // from an earlier attempt: the verdict on the head is not in yet.
    // REQUESTED is in the enumeration too, and it is the member a denylist
    // written from memory forgets — which is why this axis is an allowlist
    // (`status == COMPLETED`) rather than a list of in-flight states.
    for (const status of [
      'QUEUED',
      'IN_PROGRESS',
      'WAITING',
      'PENDING',
      'REQUESTED',
      'A_STATUS_GITHUB_ADDS_LATER',
    ]) {
      expect(
        run({ checks: [{ name: 'a', status, conclusion: 'SUCCESS' }] }).state,
      ).toBe('pending');
    }
    for (const conclusion of ['MOON_PHASE', 'DEGRADED', 'ABANDONED']) {
      expect(
        run({ checks: [{ name: 'a', status: 'COMPLETED', conclusion }] }).state,
      ).toBe('pending');
      expect(
        run({
          checks: [{ name: 'a', status: 'COMPLETED', conclusion }, ...GREEN],
        }).state,
      ).toBe('pending');
    }
    // The rollup is read live, after the checkout: a rollup describing any
    // other commit says nothing about the checked-out head.
    expect(run({ checks: GREEN, checksHead: OTHER }).state).toBe('none');
    expect(run({ checks: RED, checksHead: OTHER }).state).toBe('none');
    // CANCELLED is not a failure here, matching the scan's own N_RED_NOW
    // filter — but not-red is not green: a cancelled run produced no
    // verdict, so it classifies pending like every verdict-less state and
    // can never mint the charge-enabling premise.
    expect(
      run({
        checks: [{ name: 'a', status: 'COMPLETED', conclusion: 'CANCELLED' }],
      }).state,
    ).toBe('pending');
    expect(
      run({
        checks: [
          { name: 'a', status: 'COMPLETED', conclusion: 'CANCELLED' },
          ...GREEN,
        ],
      }).state,
    ).toBe('pending');
    // The loop's OWN lanes going red is its business, not the PR's — the
    // charge verdict excludes every own-lane workflow (the canonical
    // five-name filter), with no review-address carve-out: a failed prior
    // address round is feedback for the next round, not a regression the
    // pushed code introduced, and an in-flight own check is observer
    // noise on the triggers whose suite attaches to the PR head. The
    // carve-out survives at the FEEDBACK sites (N_FAILED_CHECKS /
    // N_RED_NOW). All FIVE own-lane workflow names are exercised — a name
    // dropped from the jq filter would read as a PR-side regression here.
    for (const loopWorkflow of [
      'Qwen Autofix',
      '🧐 Qwen Pull Request Review',
      'Qwen CI Failure Patrol',
      'Qwen Autofix Fork Bridge',
      'Qwen Autofix Fork Signal',
    ]) {
      expect(
        run({
          checks: [
            {
              name: 'build',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              workflowName: loopWorkflow,
            },
            ...GREEN,
          ],
        }).state,
      ).toBe('green');
      // An own lane ALONE is no signal at all: excluded by the filter, it
      // leaves an empty set — unknown, never the red a charge needs.
      expect(
        run({
          checks: [
            {
              name: 'build',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              workflowName: loopWorkflow,
            },
          ],
        }).state,
      ).toBe('none');
    }
    // The round's own in-flight check must not hold the verdict pending.
    expect(
      run({
        checks: [
          {
            name: 'review-address (1)',
            status: 'IN_PROGRESS',
            conclusion: null,
            workflowName: 'Qwen Autofix',
          },
          ...GREEN,
        ],
      }).state,
    ).toBe('green');
  });

  it('charges the prior round only when all four facts hold', () => {
    // The whole point: green head in, red head out, nothing else moved.
    expect(run({ checks: RED, comments: pushMarker({}) }).regressed).toBe('3');
    // The head MOVED — a human push or a base update owns the red, not the
    // bot's round.
    expect(
      run({ checks: RED, comments: pushMarker({ head: OTHER }) }).regressed,
    ).toBe('');
    // ...and the equality binds the rollup too: a red rollup for a commit
    // pushed after the checkout is not the checked-out head's red.
    expect(
      run({ checks: RED, checksHead: OTHER, comments: pushMarker({}) })
        .regressed,
    ).toBe('');
    // The round pushed onto an already-red head: it did not create this.
    expect(
      run({ checks: RED, comments: pushMarker({ pre: 'red' }) }).regressed,
    ).toBe('');
    expect(
      run({ checks: RED, comments: pushMarker({ pre: 'pending' }) }).regressed,
    ).toBe('');
    expect(
      run({ checks: RED, comments: pushMarker({ pre: 'none' }) }).regressed,
    ).toBe('');
    // A re-arm moved the window: the old round is not this window's charge.
    expect(
      run({ checks: RED, comments: pushMarker({ key: 'w0' }) }).regressed,
    ).toBe('');
    // ...and when this run's own matrix window is the stale one (a
    // supersede-exempt conflict round after a re-arm), the charge stays
    // with the live window: the brake walks headlines under the live key,
    // so a charge keyed to the dead window would never land there.
    expect(
      run({
        checks: RED,
        comments: pushMarker({ key: 'w0' }),
        window: 'w0',
        liveKey: 'w1',
      }).regressed,
    ).toBe('');
    // Head is green now — nothing to charge.
    expect(run({ checks: GREEN, comments: pushMarker({}) }).regressed).toBe('');
    // A failed own address run beside a green suite is feedback, not a
    // regression: the charge path never bills the prior round for it.
    expect(
      run({
        checks: [
          {
            name: 'review-address (1)',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            workflowName: 'Qwen Autofix',
          },
          ...GREEN,
        ],
        comments: pushMarker({}),
      }).regressed,
    ).toBe('');
    // Same for a red auxiliary lane of the fleet.
    expect(
      run({
        checks: [
          {
            name: 'review-pr',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            workflowName: '🧐 Qwen Pull Request Review',
          },
          ...GREEN,
        ],
        comments: pushMarker({}),
      }).regressed,
    ).toBe('');
    // No push marker at all (a no-op round pushed nothing that could
    // regress): fail open.
    expect(run({ checks: RED, comments: [] }).regressed).toBe('');
    // A marker forged by anyone other than the bot is not evidence.
    expect(
      run({
        checks: RED,
        comments: pushMarker({}).map((c) => ({
          ...c,
          user: { login: 'someone-else' },
        })),
      }).regressed,
    ).toBe('');
  });

  it('reads the NEWEST push marker, not the first', () => {
    const [older] = pushMarker({ round: 2, head: OTHER });
    const [newer] = pushMarker({ round: 5, head: HEAD });
    expect(
      run({
        checks: RED,
        comments: [
          { ...older, created_at: '2026-01-01T00:00:00Z' },
          { ...newer, created_at: '2026-01-02T00:00:00Z' },
        ],
      }).regressed,
    ).toBe('5');
  });

  it('stamps the push marker on the pushed report and nowhere else', () => {
    // Only an ACTED round can regress, so only the pushed report carries
    // autofix-push — and it names the PUSHED sha, not REPORT_HEAD (which
    // deliberately records the PRE-round head for the redcheck marker).
    expect(pushAndReportScript).toContain(
      '<!-- autofix-push round=${NEXT_ROUND} head=${PUSHED_HEAD} pre=${PUSH_PRE} key=${WINDOW:-none} -->',
    );
    // The field carries the CLASSIFIER's verdict, not a literal: replacing
    // this one line with `PUSH_PRE=green` would leave the whole mechanism
    // shaped exactly as it is while charging every red head to the round.
    expect(pushAndReportScript).toContain('PUSH_PRE="${CHECK_STATE:-none}"');
    // A salvage-merged branch move or a base-conflict merge means the pushed
    // head did not start from the head prepare classified: the premise is
    // stamped unknown.
    expect(pushAndReportScript).toContain(
      "[[ \"${PUSH_RACE_MERGED}\" == 'true' ]] && PUSH_PRE='none'",
    );
    expect(pushAndReportScript).toContain(
      "[[ \"${CONFLICT:-false}\" == 'true' ]] && PUSH_PRE='none'",
    );
    // ...and so does any merge commit the push carries past the head
    // prepare classified (a clean in-round merge of main trips neither arm
    // above): the pushed head then holds content prepare never classified.
    expect(pushAndReportScript).toContain(
      '[[ -n "$(git rev-list --merges "${REPORT_HEAD}..${PUSHED_HEAD}" 2>/dev/null)" ]] && PUSH_PRE=\'none\'',
    );
    // When the push landed but the report post failed, a marker-only
    // comment still carries the push record — the only record a later
    // round can charge a regression against.
    expect(pushAndReportScript).toContain(
      'gh pr comment "${PR}" --repo "${REPO}" --body-file "${WORKDIR}/push-marker.md"',
    );
    // ...and the fallback is gated on the af-157 state the round AUTHORED,
    // never on its outcome: a no-op round pushes nothing, but the
    // regression it observed about the PRIOR round is just as
    // unrecoverable once its report is lost, because the marker it read is
    // superseded by the next push. Both markers are emitted under their
    // own presence guard, so neither rides a round that has none.
    // The REPORT-post give-up arm, not the push-retry give-up above it.
    const giveUpArm = pushAndReportScript.slice(
      pushAndReportScript.indexOf(
        'report post failed ${attempt} times for PR #${PR}; giving up',
      ),
      pushAndReportScript.indexOf("REPORT_POSTED}\" == 'true'"),
    );
    expect(giveUpArm.length).toBeGreaterThan(200);
    expect(giveUpArm).not.toContain('"${OUTCOME:-}" == \'fixed\'');
    expect(giveUpArm).toContain(
      '[[ -n "${PUSHED_HEAD:-}" || -n "${REGRESSED_ROUND:-}" ]]',
    );
    expect(giveUpArm).toContain(
      '<!-- autofix-push round=${NEXT_ROUND} head=${PUSHED_HEAD} pre=${PUSH_PRE} key=${WINDOW:-none} -->',
    );
    expect(giveUpArm).toContain(
      '<!-- autofix-regression round=${REGRESSED_ROUND} key=${WINDOW:-none} -->',
    );
    // Each marker under its own presence guard, so neither rides a round
    // that has none.
    expect(
      giveUpArm.indexOf('if [[ -n "${PUSHED_HEAD:-}" ]]; then'),
    ).toBeLessThan(giveUpArm.indexOf('autofix-push round='));
    expect(
      giveUpArm.indexOf('if [[ -n "${REGRESSED_ROUND:-}" ]]; then'),
    ).toBeLessThan(giveUpArm.indexOf('autofix-regression round='));
    // R31-2: the fallback note also carries the eval marker, in both arms
    // — round numbering reads autofix-eval only, so a fallback-posted
    // round that consumes no number makes the NEXT round reuse it, and
    // the brake's regression walk then charges two rounds as one.
    expect(giveUpArm).toContain(
      '<!-- autofix-eval ts=${NEWEST} acted=true round=${NEXT_ROUND} win=${WINDOW:-none} run=${GITHUB_RUN_ID} -->',
    );
    expect(giveUpArm).toContain(
      '<!-- autofix-eval ts=${NEWEST} acted=false round=${ROUND} win=${WINDOW:-none} run=${GITHUB_RUN_ID} -->',
    );
    // The emitter's headline shape and the brake's reader agree on where
    // the round number sits.
    expect(pushAndReportScript).toContain(
      'Addressed the latest review feedback (round ${NEXT_ROUND}/${MAX_ROUNDS})',
    );
    expect(workflow).toContain('[[ "${H}" =~ \\(round\\ ([0-9]+)/ ]]');
    expect(
      '🤖 Addressed the latest review feedback (round 12/100). What changed'.match(
        /\(round ([0-9]+)\//,
      )?.[1],
    ).toBe('12');
    expect(pushAndReportScript).toContain('PUSHED_HEAD="$(git rev-parse HEAD');
    // headRefOid rides the same read as the rollup, so the classifier can
    // bind its verdict to the commit the rollup describes.
    expect(prepareBranchAndFeedbackStep).toContain(
      '--json statusCheckRollup,headRefOid',
    );
    expect(prepareBranchAndFeedbackStep).toContain(
      'ROLLUP_HEAD="$(jq -r \'.headRefOid // ""\' <<< "${PR_ROLLUP}"',
    );
    // Two emitters: the report, and the marker-only fallback for a report
    // that could not be posted.
    expect(
      (pushAndReportScript.match(/<!-- autofix-push /g) ?? []).length,
    ).toBe(2);
    // The OBSERVATION rides every report shape: a run of failures after a
    // regressing push must not lose the record.
    expect(reviewAddressReportStep).toContain(
      '<!-- autofix-regression round=${REGRESSED_ROUND} key=${WINDOW:-none} -->',
    );
    // The marker-only fallback carries the regression observation too:
    // the report that would have carried it is the one that failed.
    expect(pushAndReportScript).toMatch(
      /<!-- autofix-push round=\$\{NEXT_ROUND\} head=\$\{PUSHED_HEAD\} pre=\$\{PUSH_PRE\} key=\$\{WINDOW:-none\} -->"\n[\s\S]{0,500}?<!-- autofix-regression round=\$\{REGRESSED_ROUND\} key=\$\{WINDOW:-none\} -->"[\s\S]{0,200}?\} > "\$\{WORKDIR\}\/push-marker\.md"/,
    );
    expect(
      (pushAndReportScript.match(/<!-- autofix-regression round=/g) ?? [])
        .length,
    ).toBe(3);
    // The visible disclosure rides beside the marker on every report shape
    // — pushed, no-op and failure — not only the pushed one.
    expect(
      (pushAndReportScript.match(/Regression charged to round/g) ?? []).length,
    ).toBe(2);
    expect(reviewAddressReportStep).toContain('Regression charged to round');
    // Both report steps receive the charge; only the push step (the marker
    // emitter) reads the head state.
    expect(
      (
        workflow.match(
          /REGRESSED_ROUND: '\$\{\{ steps\.prepare\.outputs\.regressed_round \}\}'/g,
        ) ?? []
      ).length,
    ).toBe(2);
    expect(
      (
        workflow.match(
          /CHECK_STATE: '\$\{\{ steps\.prepare\.outputs\.check_state \}\}'/g,
        ) ?? []
      ).length,
    ).toBe(1);
  });
});

describe('review verification gate: preexisting output is consumed', () => {
  it('Finalize verification selects the flag from the same attempt as the outcome', () => {
    expect(workflow).toContain(
      "FIRST_PREEXISTING: '${{ steps.verify.outputs.preexisting }}'",
    );
    expect(workflow).toContain(
      "REPAIR_PREEXISTING: '${{ steps.verify_repair.outputs.preexisting }}'",
    );
    expect(workflow).toMatch(
      /PREEXISTING="\$\{FIRST_PREEXISTING\}"\n\s*if \[\[ "\$\{REPAIR_ATTEMPTED\}" == 'true' \]\]; then\n\s*PREEXISTING="\$\{REPAIR_PREEXISTING\}"/,
    );
  });

  it('the failure report reads it and picks the clause by the compare', () => {
    expect(workflow).toContain(
      "PREEXISTING: '${{ steps.final_verify.outputs.preexisting }}'",
    );
    // behind/diverged → base update; a MEASURED not-behind → the branch's
    // own pre-round code (an up-to-date branch cannot be cured by merging
    // main); an EMPTY CMP_R means the compare never ran (a transient API
    // failure) and must not assert either — it says the base state could
    // not be compared.
    expect(workflow).toContain('needs a base update (merge main)');
    expect(workflow).toContain('the base state could not be compared');
    // The YAML embeds the apostrophe via shell quoting, so match around it.
    expect(workflow).toContain('own pre-round code needs attention');
    expect(workflow).toMatch(
      /if \[\[ "\$\{CMP_R:-\}" == 'behind' \|\| "\$\{CMP_R:-\}" == 'diverged' \]\]; then/,
    );
    expect(workflow).toMatch(/elif \[\[ -z "\$\{CMP_R:-\}" \]\]; then/);
    // Correspondence, not just existence: swapping the clause bodies must
    // fail. Each {0,600} bound keeps the match inside this if/elif/else —
    // a swapped clause puts its anchor on the wrong side of the arm it
    // belongs to, more than 600 chars away.
    expect(workflow).toMatch(
      /if \[\[ "\$\{CMP_R:-\}" == 'behind' \|\| "\$\{CMP_R:-\}" == 'diverged' \]\]; then[\s\S]{0,600}?needs a base update \(merge main\)[\s\S]{0,600}?elif \[\[ -z "\$\{CMP_R:-\}" \]\]; then[\s\S]{0,600}?could not be compared[\s\S]{0,600}?else[\s\S]{0,600}?own pre-round code needs attention/,
    );
  });

  it('the evidence window flexes so the document clears the render cap', () => {
    // The report renders head -c 3900 of the finished document; the script
    // sizes the tail against its preamble so the closing fence survives.
    expect(workflow).toContain('head -c 3900 "${WORKDIR}/gate-rejection.md"');
    expect(reviewVerificationRunner).toContain(
      'tail_budget=$(( 3300 - ${#preamble} ))',
    );
    expect(reviewVerificationRunner).toContain(
      'tail -c "${tail_budget}" "${GATE_LOG}"',
    );
  });
});

describe('run-agent idle watchdog', () => {
  // Four observed sandbox hangs (#8663 x2, #8761 r3, #8763 r4) printed their
  // last byte at docker container entry and then sat SILENT for the whole
  // 2-hour absolute budget — four different runners, two image versions, so
  // the watchdog lives in the runner script, not the environment. A wedged
  // sandbox produces nothing; stream-json makes active headless work emit
  // progress before its final result. These tests execute the REAL script
  // with a stub agent whose only difference is whether it keeps talking.
  const runAgent = ({ stub, idleMs, timeoutMs = 60_000 }) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-idle-'));
    try {
      const workdir = join(dir, 'wd');
      mkdirSync(workdir);
      writeFileSync(join(workdir, 'feedback.md'), 'feedback\n');
      const bin = join(dir, 'qwen');
      writeFileSync(bin, stub);
      chmodSync(bin, 0o755);
      const res = spawnSync(
        process.execPath,
        [
          resolve('.qwen/skills/autofix/scripts/run-agent.mjs'),
          '--mode',
          'address-review',
          '--pr',
          '1',
          '--issue',
          '1',
          '--qwen-bin',
          bin,
          '--workdir',
          workdir,
        ],
        {
          encoding: 'utf8',
          timeout: subprocessTimeoutMs,
          env: {
            ...process.env,
            AGENT_WORKDIR: workdir,
            QWEN_IDLE_TIMEOUT_MS: String(idleMs),
            QWEN_TIMEOUT_MS: String(timeoutMs),
          },
        },
      );
      return {
        status: res.status,
        stdout: res.stdout,
        failure: existsSync(join(workdir, 'failure.md'))
          ? readFileSync(join(workdir, 'failure.md'), 'utf8')
          : '',
        agentLog: existsSync(join(workdir, 'agent.log'))
          ? readFileSync(join(workdir, 'agent.log'), 'utf8')
          : '',
        timeoutSentinel: existsSync(join(workdir, 'agent-timeout'))
          ? readFileSync(join(workdir, 'agent-timeout'), 'utf8')
          : null,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('kills a silent agent at the idle window, naming the idle limit', () => {
    // The hang shape: one line at startup, then nothing, ever.
    const r = runAgent({
      stub: '#!/bin/bash\necho "entering sandbox"\nsleep 600\n',
      idleMs: 1200,
    });
    expect(r.status).not.toBe(0);
    expect(r.failure).toContain('idle-timeout (no output for 1200ms');
    // NOT the absolute-budget wording: the comment must say which limit
    // fired, or the operator tunes the wrong knob.
    expect(r.failure).not.toContain('timeout (60000ms)');
    // The sentinel routes the round to RETRY; deleting `timedOut = true`
    // from the idle branch must fail here (the absolute-timeout test pins
    // the same sentinel for its own path).
    expect(r.timeoutSentinel).toContain('idle-timeout (no output for 1200ms');
  });

  it('never fires while the agent emits protocol events, however slowly', () => {
    // Output every 400ms with a 1500ms idle window: an absolute-timer
    // regression disguised as an idle watchdog would kill this run.
    const r = runAgent({
      stub: [
        '#!/bin/bash',
        'for i in $(seq 1 8); do echo "{\\"type\\":\\"progress\\",\\"step\\":$i}"; sleep 0.4; done',
        // The mode's output contract: a real run ends by writing its
        // summary, and the script fails a run that produced neither output.
        'echo summary > "${AGENT_WORKDIR}/address-summary.md"',
        'exit 0',
      ].join('\n'),
      idleMs: 1500,
    });
    expect(r.status).toBe(0);
    expect(r.failure).toBe('');
  });

  it('never fires while the agent talks on stderr only', () => {
    // The sandbox launcher emits ContainerName on stderr, and a cold
    // runner's image pull or docker progress is a realistic stderr-only
    // span with quiet stdout — the liveness contract covers both streams.
    const r = runAgent({
      stub: [
        '#!/bin/bash',
        'for i in $(seq 1 8); do echo "tick $i" >&2; sleep 0.4; done',
        'echo summary > "${AGENT_WORKDIR}/address-summary.md"',
        'echo done',
        'exit 0',
      ].join('\n'),
      idleMs: 1500,
    });
    expect(r.status).toBe(0);
    expect(r.failure).toBe('');
  });

  it('does not treat an unterminated stdout byte stream as progress', () => {
    const r = runAgent({
      stub: [
        '#!/bin/bash',
        'for i in $(seq 1 20); do printf x; sleep 0.2; done',
        'echo summary > "${AGENT_WORKDIR}/address-summary.md"',
        'exit 0',
      ].join('\n'),
      idleMs: 700,
      timeoutMs: 2400,
    });

    expect(r.status).not.toBe(0);
    expect(r.failure).toContain('idle-timeout (no output for 700ms');
    expect(r.failure).not.toContain('timeout (2400ms)');
  });

  it('requests streamed partial progress so active headless work refreshes the watchdog', () => {
    const r = runAgent({
      stub: [
        '#!/bin/bash',
        'if [[ " $* " == *" --output-format stream-json "* && " $* " == *" --include-partial-messages "* ]]; then',
        '    for i in $(seq 1 8); do echo "{\\"type\\":\\"stream_event\\",\\"event\\":{\\"type\\":\\"input_json_delta\\",\\"partial_json\\":\\"x\\"}}"; sleep 0.4; done',
        'else',
        '    sleep 4',
        'fi',
        'echo summary > "${AGENT_WORKDIR}/address-summary.md"',
        'exit 0',
      ].join('\n'),
      idleMs: 1500,
    });
    expect(r.status).toBe(0);
    expect(r.failure).toBe('');
  });

  it('keeps partial events in the artifact without flooding step output', () => {
    const payload = 'x'.repeat(10_000);
    const streamEvent = JSON.stringify({
      type: 'stream_event',
      event: { type: 'input_json_delta', partial_json: payload },
    });
    const r = runAgent({
      stub: [
        '#!/bin/bash',
        `printf '%s\\n' '${streamEvent}'`,
        'echo summary > "${AGENT_WORKDIR}/address-summary.md"',
        'exit 0',
      ].join('\n'),
      idleMs: 1500,
    });

    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain(payload);
    expect(r.agentLog).toContain(payload);
  });

  it('bounds an unterminated stdout line while retaining the artifact', () => {
    const r = runAgent({
      stub: [
        '#!/bin/bash',
        "head -c 2097152 /dev/zero | tr '\\0' x",
        'echo summary > "${AGENT_WORKDIR}/address-summary.md"',
        'exit 0',
      ].join('\n'),
      idleMs: 1500,
    });

    expect(r.status).toBe(0);
    expect(r.stdout.length).toBeLessThan(10_000);
    expect(r.agentLog.length).toBe(2_097_152);
  });

  it('keeps idle timeout validation finite and positive', () => {
    expect(readFileSync(autofixRunnerScriptPath, 'utf8')).toContain(`
const QWEN_IDLE_TIMEOUT_MS =
  Number.isFinite(parsedIdleTimeoutMs) && parsedIdleTimeoutMs > 0
    ? parsedIdleTimeoutMs
    : 20 * 60 * 1000;
`);
  });
});

describe('stale sandbox container cleanup', () => {
  // Two layers. The kill path: run-agent.mjs captures the container name
  // its child's launcher printed and force-removes exactly that container
  // when a budget/idle kill fires — ownership is unambiguous there, which
  // is why the startup reap below may not touch running containers. The
  // startup reap: a JOB timeout still reaps only the host-side docker
  // client, so both sandboxed jobs reap before the sandbox picks a name
  // (observed: a later leg's name counter found qwen-code-0.21.8-0
  // occupied) — but the docker daemon is per HOST and this pool runs
  // several registrations on one OS, so a RUNNING container can belong to
  // a concurrent job on another registration: the reap is restricted to
  // provably-dead states.
  it('both agent jobs remove stale qwen-code containers at start', () => {
    const step = "- name: 'Remove stale sandbox containers'";
    expect(workflow.split(step).length - 1).toBe(2);
    for (const jobId of ['issue-autofix', 'review-address']) {
      const j = getWorkflowJob(workflow, jobId);
      expect(j, jobId).toContain(step);
      expect(j, jobId).toContain(
        "timeout 30 docker ps -aq --filter 'name=qwen-code-' --filter 'status=exited' --filter 'status=dead'",
      );
      // Best-effort hygiene under bash -eo pipefail: a daemon blip, a
      // racing reap on another registration, or a container that refuses
      // removal must not kill the round at setup — and an alive-but-wedged
      // daemon must not block the step until the job timeout, so every
      // docker call runs under `timeout`.
      expect(j, jobId).toContain(
        "STALE=\"$(timeout 30 docker ps -aq --filter 'name=qwen-code-' --filter 'status=exited' --filter 'status=dead' 2>/dev/null)\" || STALE=''",
      );
      expect(j, jobId).toContain(
        'xargs -r -I{} timeout 30 docker rm -f {} > /dev/null 2>&1 || true',
      );
      // Before the sandbox can pick a colliding name.
      expect(j.indexOf(step)).toBeLessThan(
        j.indexOf("- name: 'Reset autofix workspace'"),
      );
    }
  });

  // The kill path is shared by the idle watchdog and the absolute budget
  // timer (both fire escalateKill). Pin BOTH branches: a future edit that
  // keeps the container removal on only one of them leaks the other's
  // sandbox while a single-branch test still passes.
  const runKillPath = (idleTimeoutMs, timeoutMs) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-orphan-'));
    try {
      const workdir = join(dir, 'wd');
      mkdirSync(workdir);
      writeFileSync(join(workdir, 'feedback.md'), 'feedback\n');
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'docker'),
        '#!/bin/bash\necho "$@" >> "${AGENT_WORKDIR}/docker-calls.txt"\nexit 0\n',
      );
      chmodSync(join(bin, 'docker'), 0o755);
      // The launcher line exactly as packages/cli/src/serve/sandbox.ts
      // prints it, then the wedge shape: one line, then silence.
      const stub = join(dir, 'qwen');
      writeFileSync(
        stub,
        '#!/bin/bash\necho "ContainerName (regular): qwen-code-9.9.9-9" >&2\nsleep 600\n',
      );
      chmodSync(stub, 0o755);
      const res = spawnSync(
        process.execPath,
        [
          resolve(autofixRunnerScriptPath),
          '--mode',
          'address-review',
          '--pr',
          '1',
          '--issue',
          '1',
          '--qwen-bin',
          stub,
          '--workdir',
          workdir,
        ],
        {
          encoding: 'utf8',
          timeout: subprocessTimeoutMs,
          env: {
            ...process.env,
            AGENT_WORKDIR: workdir,
            PATH: `${bin}:${process.env.PATH}`,
            QWEN_IDLE_TIMEOUT_MS: idleTimeoutMs,
            QWEN_TIMEOUT_MS: timeoutMs,
          },
        },
      );
      return {
        status: res.status,
        failure: existsSync(join(workdir, 'failure.md'))
          ? readFileSync(join(workdir, 'failure.md'), 'utf8')
          : '',
        calls: existsSync(join(workdir, 'docker-calls.txt'))
          ? readFileSync(join(workdir, 'docker-calls.txt'), 'utf8').trim()
          : '',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('an idle kill removes only the running sandbox its own agent launched', () => {
    // The startup reaper stays restricted to exited/dead containers (a
    // running one can belong to a concurrent job on another registration),
    // so the running orphan a kill creates is removed by the kill path
    // itself: run-agent.mjs captures the container name its child's
    // launcher printed and force-removes exactly that one.
    const r = runKillPath('1200', '60000');
    expect(r.status).not.toBe(0);
    expect(r.failure).toContain('idle-timeout (no output for 1200ms');
    // The ONLY docker call is the owned container's removal.
    expect(r.calls.split('\n')).toEqual(['rm -f -- qwen-code-9.9.9-9']);
  });

  it('a budget kill removes only the running sandbox its own agent launched', () => {
    // The idle window sits far above the absolute budget, so the budget
    // timer is the branch that fires here (the idle variant above pins the
    // shared kill path from the other side).
    const r = runKillPath('600000', '1200');
    expect(r.status).not.toBe(0);
    expect(r.failure).toContain('timeout (1200ms)');
    expect(r.failure).not.toContain('idle-timeout');
    expect(r.calls.split('\n')).toEqual(['rm -f -- qwen-code-9.9.9-9']);
  });
});

describe('report-step stale-base hold while review-pr is in flight (#10110)', () => {
  // The scan's dispatch gate (#8888) covers every push the SCAN can make,
  // but the report step's stale-base retry calls update-branch hours after
  // that gate last looked — the one loop-owned head move outside the hold.
  // Full rationale → qwen-autofix.md#af-156.

  it('probes for a live review before the report-step update-branch', () => {
    const probeAt = reviewAddressReportStep.indexOf('REVIEW_LIVE_R=');
    const updateAt = reviewAddressReportStep.indexOf(
      'gh api -X PUT "repos/${REPO}/pulls/${PR}/update-branch" -f expected_head_sha="${REPORT_HEAD}"',
    );
    expect(probeAt).toBeGreaterThan(-1);
    expect(updateAt).toBeGreaterThan(probeAt);
    // Both probe layers, mirroring the scan gate: the rollup filter (any
    // started review-pr check) and the runs-API fallback for lifecycle runs
    // still parked in the delay window with no check-run yet. The probe is
    // lifecycle-scoped by construction — a command run carries no PR-head
    // check and the runs fallback is event-scoped (af-156).
    expect(reviewAddressReportStep).toContain('<<< "${ROLLUP_R}"');
    expect(reviewAddressReportStep).toContain(
      'actions/workflows/qwen-triage.yml/runs?event=pull_request_target',
    );
    // The update runs only on a falsy probe — fail-open: a probe error must
    // not wedge stale-base recovery, so errors read as "no review live".
    // R32-1: the deferral is only honest while a next round exists — at
    // the cap the scan's round gate parks the PR before any report step,
    // so the hold yields to the refresh there.
    expect(reviewAddressReportStep).toContain(
      'if [[ "${REVIEW_LIVE_R}" == \'true\' && "${MARK_ROUND}" -lt "${MAX_ROUNDS}" ]]; then\n                          STALE_BASE_DEFERRED=true\n                        elif gh api -X PUT',
    );
    expect(designDoc).toContain('At the cap itself (MARK_ROUND ==');
  });

  it('refreshes instead of deferring on the capped round (replayed decision)', () => {
    // The hold's branch choice, executed: the block from the rollup probe
    // through the update-branch PUT runs verbatim with a stub gh (live
    // rollup, PUT logged) and the real jq. Below the cap a live review
    // defers; AT the cap (MARK_ROUND == MAX_ROUNDS) the same live review
    // must yield to the refresh, because the next scan the deferred
    // headline promises is the one the round gate skips (R32-1).
    const start = reviewAddressReportStep.indexOf(
      'ROLLUP_R="$(gh pr view "${PR}" --repo "${REPO}" --json statusCheckRollup',
    );
    const putAt = reviewAddressReportStep.indexOf(
      'elif gh api -X PUT "repos/${REPO}/pulls/${PR}/update-branch"',
      start,
    );
    const end =
      reviewAddressReportStep.indexOf('\n                        fi', putAt) +
      '\n                        fi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(putAt).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(putAt);
    const block = reviewAddressReportStep.slice(start, end);
    const decide = ({ markRound, maxRounds, live }) => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-hold-'));
      try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        const ghLog = join(dir, 'gh.log');
        writeFileSync(
          join(bin, 'gh'),
          [
            '#!/bin/bash',
            `echo "$*" >> "${ghLog}"`,
            'case "$*" in',
            '  *"--json statusCheckRollup"*) printf "%s\\n" "$ROLLUP_JSON" ;;',
            '  *"update-branch"*) exit 0 ;;',
            '  *) exit 1 ;;',
            'esac',
          ].join('\n') + '\n',
        );
        chmodSync(join(bin, 'gh'), 0o755);
        const rollup = live
          ? [
              {
                name: 'review-pr',
                workflowName: '🧐 Qwen Pull Request Review',
                status: 'IN_PROGRESS',
              },
            ]
          : [];
        const out = execFileSync(
          'bash',
          [
            '-c',
            [
              'set -euo pipefail',
              'PR=1; REPO=o/r; REPORT_HEAD=sha-head',
              `MARK_ROUND=${markRound}; MAX_ROUNDS=${maxRounds}`,
              'STALE_BASE_DEFERRED=false; STALE_BASE_RETRY=false',
              block,
              'printf "deferred=%s retry=%s\\n" "$STALE_BASE_DEFERRED" "$STALE_BASE_RETRY"',
            ].join('\n'),
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              ROLLUP_JSON: JSON.stringify(rollup),
            },
          },
        ).trim();
        const put = readFileSync(ghLog, 'utf8').includes('update-branch');
        return `${out} put=${put}`;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // Below the cap, a live review defers and the PUT is withheld.
    expect(decide({ markRound: 5, maxRounds: 10, live: true })).toBe(
      'deferred=true retry=false put=false',
    );
    // At the cap the same live review yields: the PUT is issued and the
    // deferred headline (with its "next scan" promise) is never taken.
    expect(decide({ markRound: 10, maxRounds: 10, live: true })).toBe(
      'deferred=false retry=true put=true',
    );
    // No live review: the refresh runs whatever the round.
    expect(decide({ markRound: 10, maxRounds: 10, live: false })).toBe(
      'deferred=false retry=true put=true',
    );
  });

  it('defers with the retry branch sentinel and an exempted headline', () => {
    // Deferred keeps the exact semantics of the retry branch minus the
    // update: the 9999 sentinel keeps feedback live so the next round
    // re-runs and ITS report step refreshes the base once the review landed.
    const deferred = reviewAddressReportStep.match(
      /elif \[\[ "\$\{STALE_BASE_DEFERRED\}" == 'true' \]\]; then[\s\S]*?(?=\n {16}else)/,
    )?.[0];
    expect(deferred).toBeTruthy();
    expect(deferred).toContain("MARK_TS='9999-12-31T23:59:59Z'");
    expect(deferred).toContain('deferred a stale-base refresh');
    expect(deferred).toContain('#10110');
    // The deferred headline joins the streak-reset needles: a round that
    // failed because it was reviewed at the wrong moment is not evidence
    // about the PR.
    expect(reviewAddressReportStep).toContain(
      '|| "${H}" == *"deferred a stale-base refresh"*',
    );
  });

  it('detects a live review through the replayed rollup filter', () => {
    const filter = reviewAddressReportStep.match(
      /REVIEW_LIVE_R="\$\(jq -r '([\s\S]*?)' <<< "\$\{ROLLUP_R\}"/,
    )?.[1];
    expect(filter).toBeTruthy();
    const probe = (checks) =>
      execFileSync('jq', ['-r', filter], {
        input: JSON.stringify(checks),
        encoding: 'utf8',
      }).trim();
    const live = {
      name: 'review-pr',
      workflowName: '🧐 Qwen Pull Request Review',
      status: 'IN_PROGRESS',
    };
    expect(probe([live])).toBe('true');
    expect(probe([{ ...live, status: 'QUEUED' }])).toBe('true');
    // A finished review does not hold, and neither does a live check that
    // is not the review workflow's review-pr.
    expect(
      probe([{ ...live, status: 'COMPLETED', conclusion: 'SUCCESS' }]),
    ).toBe('false');
    expect(probe([{ ...live, workflowName: 'CI' }])).toBe('false');
    expect(probe([{ ...live, name: 'lint' }])).toBe('false');
    expect(probe([])).toBe('false');
  });

  it('detects a delay-parked lifecycle run through the replayed runs filter', () => {
    const filter = reviewAddressReportStep.match(
      /jq -r --arg pr "\$\{PR\}" --arg head "\$\{LIVE_HEAD_R\}" '([\s\S]*?)' 2> \/dev\/null \|\| echo/,
    )?.[1];
    expect(filter).toBeTruthy();
    const probe = (runs, pr = '9729', head = 'sha-live') =>
      execFileSync(
        'jq',
        ['-r', '--arg', 'pr', pr, '--arg', 'head', head, filter],
        {
          input: JSON.stringify({ workflow_runs: runs }),
          encoding: 'utf8',
        },
      ).trim();
    const parked = {
      event: 'pull_request_target',
      status: 'waiting',
      head_sha: 'sha-live',
      pull_requests: [],
    };
    expect(probe([parked])).toBe('true');
    // Matches by PR number too (fork heads may not equal the fetched head).
    expect(
      probe([
        { ...parked, head_sha: 'other', pull_requests: [{ number: 9729 }] },
      ]),
    ).toBe('true');
    // Completed runs, non-lifecycle events, and unrelated runs do not
    // hold. The command-event exclusion is a DELIBERATE scope, not coverage
    // (af-155): the hold does not see command runs, and the design doc must
    // say so instead of claiming a trigger-independent probe.
    expect(probe([{ ...parked, status: 'completed' }])).toBe('false');
    expect(probe([{ ...parked, event: 'issue_comment' }])).toBe('false');
    expect(
      probe([{ ...parked, head_sha: 'other', pull_requests: [{ number: 1 }] }]),
    ).toBe('false');
    // An empty fetched head must not wildcard-match every run.
    expect(probe([{ ...parked, head_sha: '' }], '9729', '')).toBe('false');
  });

  it('documents the hold in the design doc', () => {
    // af-155 is the hold's own entry (af-149 predates it: pinning that
    // anchor let the section be removed or renumbered with the suite green).
    expect(designDoc).toContain('<a id="af-155"></a>');
    expect(designDoc).toContain(
      'Hold the stale-base refresh while a review-pr is in flight',
    );
    expect(designDoc).toContain('deferred a stale-base refresh');
  });

  it('scopes the hold to lifecycle runs instead of claiming trigger independence (R13-2)', () => {
    // The probe pair is structurally blind to command-triggered review
    // runs: they execute against the base branch (their review-pr check
    // attaches to main's commit, never the PR's rollup) and the runs
    // fallback is event-scoped to pull_request_target. The docs and the
    // deferred headline must scope the hold to what it sees, so no reader
    // relies on protection for command runs that does not exist; the
    // mechanism fix (a PR-head-visible signal posted by command runs) is
    // deliberately deferred (af-155).
    expect(designDoc).not.toContain('trigger-independent');
    expect(designDoc).toContain('The probe sees');
    expect(designDoc).toContain('LIFECYCLE runs only');
    expect(reviewAddressReportStep).toContain(
      'but a lifecycle review of this PR is still in flight',
    );
    expect(reviewAddressReportStep).toContain(
      'Command-triggered reviews are invisible to this probe (af-155)',
    );
  });
});

describe('in-round self-review A/B (af-156)', () => {
  const skill = readAutofixSkill();
  const pushAndReport = readFileSync(pushAndReportScriptPath, 'utf8');
  // The review lane's step: the issue lane has a 'Verification gate' of its
  // own earlier in the file, so the end anchor is searched from the start.
  const prepareStart = workflow.indexOf(
    "      - name: 'Prepare branch and feedback'",
  );
  const addressStart = workflow.indexOf("      - name: 'Triage and address'");
  const prepareStep = workflow.slice(prepareStart, addressStart);
  const addressStep = workflow.slice(
    addressStart,
    workflow.indexOf("      - name: 'Verification gate'", addressStart),
  );
  const gateSection = reviewVerificationRunner.slice(
    reviewVerificationRunner.indexOf("SELF_REVIEW_RECORD='arm=off'"),
    reviewVerificationRunner.indexOf(
      '# A conflict verdict must STOP BLOCKED: completing as fixed',
    ),
  );

  it('arms the pass from the repo variable and hands the runner the arm, CLI entry and deadline', () => {
    expect(workflow).toContain(
      `SELF_REVIEW: "\${{ vars.QWEN_AUTOFIX_SELF_REVIEW || 'off' }}"`,
    );
    // Resolved once in prepare; the address cap, the repair skip and the
    // gate record all read that one output.
    expect(prepareStep).toContain(
      'echo "self_review_arm=${SELF_REVIEW_ARM}" >> "${GITHUB_OUTPUT}"',
    );
    expect(addressStep).toContain(
      `SELF_REVIEW_ARM: "\${{ steps.prepare.outputs.self_review_arm || 'off' }}"`,
    );
    expect(addressStep).toContain(
      `timeout-minutes: "\${{ runner.environment == 'github-hosted' && 130 || 250 }}"`,
    );
    expect(workflow).toContain(
      "steps.sandbox_image.outcome == 'success' && steps.prepare.outputs.self_review_arm != 'on' }}",
    );
    expect(addressStep).toContain('--self-review "${SELF_REVIEW_ARM}"');
    expect(addressStep).toContain(
      '--self-review-cli "node ${GITHUB_WORKSPACE}/dist/cli.js"',
    );
    expect(addressStep).toContain('--deadline "${ROUND_DEADLINE}"');
    // An armed round's budget stays under the self-hosted step backstop
    // with the same margin rule the unarmed budget follows; the arm never
    // runs on github-hosted, where the 120m/130m shape holds.
    const addressCaps = stepCapsOf(addressStep);
    expect(addressStep).toContain('BUDGET_CAP_MS=14400000');
    expect(14400000 / 60000).toBeLessThanOrEqual(addressCaps.selfHosted - 1);
    expect(7200000 / 60000).toBeLessThanOrEqual(addressCaps.hosted - 1);
    expect(workflow).toContain(
      "SELF_REVIEW_TIMEOUT_MS: '${{ vars.QWEN_AUTOFIX_SELF_REVIEW_TIMEOUT_MS || 14400000 }}'",
    );
    // The armed branch takes its budget from SELF_REVIEW_TIMEOUT_MS with
    // the same 240m fallback as the unarmed self-hosted default.
    expect(addressStep).toContain(
      'QWEN_TIMEOUT_MS="${SELF_REVIEW_TIMEOUT_MS:-14400000}"',
    );
    // Replay the arm block: the split runs on the PR number alone.
    const armBlock = prepareStep.match(
      /SELF_REVIEW_ARM='off'\n[\s\S]*?esac\n[ \t]*fi\n/,
    )?.[0];
    expect(armBlock).toBeTruthy();
    const armFor = (mode, pr, runnerEnvironment = 'self-hosted') =>
      execFileSync(
        'bash',
        ['-c', `${armBlock}\nprintf '%s' "$SELF_REVIEW_ARM"`],
        {
          env: {
            ...process.env,
            SELF_REVIEW: mode,
            PR: pr,
            RUNNER_ENVIRONMENT: runnerEnvironment,
          },
          encoding: 'utf8',
        },
      ).trim();
    // GitHub-hosted jobs are capped at 360 minutes whatever timeout-minutes
    // says; the armed worst case only fits on the self-hosted pool.
    expect(armFor('on', '11291', 'github-hosted')).toBe('off');
    expect(armFor('ab', '11291', 'github-hosted')).toBe('off');
    expect(armFor('ab', '11291')).toBe('on');
    expect(armFor('ab', '11290')).toBe('off');
    expect(armFor('ab', '11291x')).toBe('off');
    expect(armFor('on', '11290')).toBe('on');
    expect(armFor('off', '11291')).toBe('off');
    expect(armFor('', '11291')).toBe('off');
  });

  it('prints the three self-review lines and refuses values that could carry prose', () => {
    const prompt = (extra) =>
      execFileSync(
        process.execPath,
        [
          autofixRunnerScriptPath,
          '--mode',
          'address-review',
          '--pr',
          '5678',
          '--issue',
          '1234',
          '--workdir',
          '/tmp/autofix-review-5678',
          ...extra,
          '--print-prompt',
        ],
        { encoding: 'utf8' },
      );
    const off = prompt([]);
    expect(off).toContain('\nSelf-review: off\n');
    expect(off).toContain('\nSelf-review CLI: qwen\n');
    expect(off).toContain('\nRound deadline (UTC): unknown\n');
    const on = prompt([
      '--self-review',
      'on',
      '--self-review-cli',
      'node /work/dist/cli.js',
      '--deadline',
      '2026-09-10T12:00:00Z',
    ]);
    expect(on).toContain('\nSelf-review: on\n');
    expect(on).toContain('\nSelf-review CLI: node /work/dist/cli.js\n');
    expect(on).toContain('\nRound deadline (UTC): 2026-09-10T12:00:00Z\n');
    const refused = (args) =>
      runAutofixRunner(['--mode', 'address-review', ...args, '--print-prompt'])
        .stderr;
    expect(refused(['--self-review', 'maybe'])).toContain(
      '--self-review must be on or off',
    );
    expect(refused(['--self-review-cli', 'qwen; rm -rf /'])).toContain(
      '--self-review-cli must be a plain command path',
    );
    expect(refused(['--deadline', 'soon'])).toContain(
      '--deadline must be an ISO-8601 UTC instant',
    );
  });

  it('spells the one-pass rule in the skill and carves the CLI exception for it alone', () => {
    expect(skill).toContain('### In-round self-review');
    expect(skill).toContain(
      'Only when the Invocation block says `Self-review: on`.',
    );
    expect(skill).toContain(
      'QWEN_REVIEW_SANDBOX=off <cli> review run --approval-mode auto --effort high --json --quiet',
    );
    expect(skill).toContain('No `QWEN_SANDBOX=true` and no `env -u SANDBOX`');
    expect(skill).toMatch(/and stop: no\s+second pass/);
    expect(skill).toContain('`skipped-small`');
    expect(skill).toContain('`skipped-deadline`');
    expect(skill).toContain('the round is never blocked on its own audit');
    expect(skill).toContain('write `<workdir>/self-review.json`');
    expect(skill).toMatch(
      /The one\s+CLI exception is the in-round self-review command/,
    );
    expect(skill).toContain(
      'run the in-round self-review when the Invocation block arms it',
    );
  });

  it('validates the record in the gate, binds it to the pushed delta, and renders it as a marker', () => {
    expect(gateSection).toContain(
      'IN("converged", "findings-fixed", "deadline", "review-failed", "skipped-small", "skipped-deadline")',
    );
    expect(gateSection).toContain(
      'ACTUAL_TREE="$(git rev-parse \'HEAD^{tree}\' 2> /dev/null)"',
    );
    // Advisory only: no reject_fix on this path, and the record is
    // published on the fixed path beside the other gate outputs.
    expect(gateSection).not.toContain('reject_fix');
    expect(reviewVerificationRunner).toContain(
      'echo "self_review=${SELF_REVIEW_RECORD}" >> "${GITHUB_OUTPUT}"',
    );
    // Every gate launch carries the arm; Finalize selects the record with
    // the outcome; the report renders the selected record, not the file.
    const launches =
      workflow.match(
        /bash --norc "\$\{RUNNER_TEMP\}\/run-autofix-review-verification\.sh"/g,
      ) ?? [];
    const armed =
      workflow.match(/SELF_REVIEW_ARM="\$\{SELF_REVIEW_ARM:-off\}" \\/g) ?? [];
    expect(launches.length).toBeGreaterThan(0);
    expect(armed.length).toBe(launches.length);
    expect(workflow).toContain(
      'SELF_REVIEW="${REPAIR_SELF_REVIEW:-${FIRST_SELF_REVIEW}}"',
    );
    expect(workflow).toContain(
      "SELF_REVIEW: '${{ steps.final_verify.outputs.self_review }}'",
    );
    expect(pushAndReport).toContain(
      'echo "<!-- autofix-self-review ${SELF_REVIEW} -->"',
    );
    // Replay the render guard: a forged output cannot close the marker early.
    const renderBlock = pushAndReport.match(
      /local SELF_REVIEW_RE='[^\n]*'\n\s*if \[\[ "\$\{SELF_REVIEW:-\}" =~ \$\{SELF_REVIEW_RE\} \]\]; then\n\s*echo "<!-- autofix-self-review \$\{SELF_REVIEW\} -->"\n\s*fi/,
    )?.[0];
    // Both acted-report shapes render it.
    expect(pushAndReport.match(/^\s*emit_self_review_marker$/gm)).toHaveLength(
      2,
    );
    expect(renderBlock).toBeTruthy();
    const render = (value) =>
      execFileSync('bash', ['-c', renderBlock.replace(/^\s*local /, '')], {
        env: { ...process.env, SELF_REVIEW: value },
        encoding: 'utf8',
      });
    expect(
      render(
        'arm=on status=converged passes=1 act=0 declined=0 deferred=0 minutes=41 bound=true',
      ),
    ).toBe(
      '<!-- autofix-self-review arm=on status=converged passes=1 act=0 declined=0 deferred=0 minutes=41 bound=true -->\n',
    );
    expect(render('arm=on --> <script>')).toBe('');
    expect(render('')).toBe('');
  });

  it('runs the gate record section against real files: missing, malformed, skipped, unbound', () => {
    withRunnerDir((dir) => {
      const workdir = join(dir, 'work');
      mkdirSync(workdir, { recursive: true });
      const gateLog = join(workdir, 'gate-output.log');
      const run = (arm) =>
        execFileSync(
          'bash',
          [
            '-c',
            // The section tees its log line to stdout; only the record is
            // under test here.
            `set -eo pipefail\nGATE_LOG=${JSON.stringify(gateLog)}\n: > "$GATE_LOG"\nBRANCH=nope\n{\n${gateSection}\n} > /dev/null\nprintf '%s' "$SELF_REVIEW_RECORD"`,
          ],
          {
            env: { ...process.env, WORKDIR: workdir, SELF_REVIEW_ARM: arm },
            encoding: 'utf8',
            cwd: dir,
          },
        ).trim();
      const record = (doc) =>
        writeFileSync(join(workdir, 'self-review.json'), doc);
      const findings = { act: 0, declined: 0, deferred: 0 };
      expect(run('off')).toBe('arm=off');
      expect(existsSync(join(workdir, 'gate-advisories.md'))).toBe(false);
      expect(run('on')).toBe('arm=on status=missing');
      record('not json');
      expect(run('on')).toBe('arm=on status=invalid');
      record(
        JSON.stringify({
          version: 1,
          status: 'skipped-small',
          passes: 0,
          findings,
          minutes: 0,
        }),
      );
      expect(run('on')).toBe(
        'arm=on status=skipped-small passes=0 act=0 declined=0 deferred=0 minutes=0',
      );
      // A status that claims a pass needs a tree id; no git repository
      // answers here, so the binding resolves to bound=false, never a crash.
      record(
        JSON.stringify({
          version: 1,
          status: 'converged',
          passes: 1,
          findings,
          minutes: 41.9,
          tree: 'a'.repeat(40),
        }),
      );
      expect(run('on')).toBe(
        'arm=on status=converged passes=1 act=0 declined=0 deferred=0 minutes=41 bound=false',
      );
      // Grammar: a status outside the vocabulary or a field that is not a
      // non-negative integer is invalid — never rendered.
      record(
        JSON.stringify({
          version: 1,
          status: 'converged -->',
          passes: 1,
          findings,
          minutes: 1,
          tree: 'a'.repeat(40),
        }),
      );
      expect(run('on')).toBe('arm=on status=invalid');
      record(
        JSON.stringify({
          version: 1,
          status: 'converged',
          passes: -1,
          findings,
          minutes: 1,
          tree: 'a'.repeat(40),
        }),
      );
      expect(run('on')).toBe('arm=on status=invalid');
      expect(
        readFileSync(join(workdir, 'gate-advisories.md'), 'utf8'),
      ).toContain('in-round self-review');
    });
  });

  it('documents the arm in the design doc', () => {
    expect(designDoc).toContain('<a id="af-156"></a>');
    expect(designDoc).toContain('(#af-156)');
  });
});

describe('failed-check evidence (af-161)', () => {
  const prepareStart = workflow.indexOf(
    "      - name: 'Prepare branch and feedback'",
  );
  const prepare = workflow.slice(
    prepareStart,
    workflow.indexOf(
      "      - name: 'Post autofix status comment'",
      prepareStart,
    ),
  );
  const collectorCall = 'node .github/scripts/autofix-check-evidence.mjs';

  it('collects from the trusted base, before the PR branch is checked out', () => {
    // The collector imports the patrol's log scrubber, so BOTH files must
    // resolve from the trusted checkout. Below the checkout they would be
    // branch-supplied code running with the PAT in env (af-041/af-158).
    expect(prepare).toContain(collectorCall);
    const callAt = prepare.indexOf(collectorCall);
    expect(callAt).toBeGreaterThan(-1);
    expect(callAt).toBeLessThan(prepare.indexOf('git checkout -B "${BRANCH}"'));
    expect(callAt).toBeLessThan(
      prepare.indexOf("echo 'Restoring tracked build output"),
    );
    // A staged RUNNER_TEMP copy would need a digest and would still execute
    // after branch code has run; the working-tree call at this position is
    // what makes staging unnecessary.
    expect(prepare).not.toContain('RUNNER_TEMP}/autofix-check-evidence');
  });

  it('degrades to less evidence, never to a failed round', () => {
    expect(prepare).toContain('--json statusCheckRollup,headRefOid');
    expect(prepare).toContain(
      `|| echo '{}' > "\${WORKDIR}/check-evidence-input.json"`,
    );
    const call = prepare.slice(
      prepare.indexOf(collectorCall),
      prepare.indexOf("echo 'Restoring tracked build output"),
    );
    expect(call).toContain('--checks "${WORKDIR}/check-evidence-input.json"');
    expect(call).toContain('> "${WORKDIR}/check-evidence.md"');
    // stderr rides the whole-WORKDIR artifact upload instead of the round log.
    expect(call).toContain('2>> "${WORKDIR}/check-evidence.log"');
    expect(call).toContain('|| true');
  });

  it('feeds the section after the name-only lists and before the gate rejection', () => {
    const guard = 'if [[ -s "${WORKDIR}/check-evidence.md" ]]; then';
    expect(prepare).toContain(guard);
    const stillRed = prepare.indexOf(
      '## Still-red checks (persisting from before the last evaluation)',
    );
    const evidence = prepare.indexOf(guard);
    const rejection = prepare.indexOf(
      '# If the LAST round ended in a gate rejection',
    );
    expect(stillRed).toBeGreaterThan(-1);
    expect(evidence).toBeGreaterThan(stillRed);
    expect(rejection).toBeGreaterThan(evidence);
    expect(prepare).toContain('cat "${WORKDIR}/check-evidence.md"');
    // The excerpt is untrusted log text: it must land in feedback.md BEFORE
    // the echo that defangs both workflow-command syntaxes.
    expect(prepare.indexOf('cat "${WORKDIR}/check-evidence.md"')).toBeLessThan(
      prepare.indexOf('cat "${WORKDIR}/feedback.md" | sed'),
    );
  });

  it('runs the behavioral suite in CI and documents the wire', () => {
    // Deleting either membership entry would silently disable the only
    // coverage of the collector (precedent: autofix-status-heartbeat).
    for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
      const line = ciWorkflow
        .split('\n')
        .find((entry) => entry.trim().startsWith(`${list}:`));
      expect(line, list).toContain(
        '.github/scripts/autofix-check-evidence.test.mjs',
      );
    }
    expect(designDoc).toContain('<a id="af-161"></a>');
    expect(designDoc).toContain('(#af-161)');
    expect(workflow).toContain('qwen-autofix.md#af-161');
    // The agent is told to use the section; without this the evidence is
    // collected but never read.
    expect(readAutofixSkill()).toContain('Failed check evidence');
  });
});
