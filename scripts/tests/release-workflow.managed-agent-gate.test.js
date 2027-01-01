/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const releaseStepScriptPath = resolve('.github/scripts/run-release-step.sh');
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

const FAST_JOBS = [
  { name: 'Select the Managed Agent tier', conclusion: 'success' },
  { name: 'SDK Java (fast) / ubuntu-latest / Java 21', conclusion: 'success' },
  { name: 'Managed Agent gate', conclusion: 'success' },
];

const NONE_JOBS = [
  { name: 'Select the Managed Agent tier', conclusion: 'success' },
  { name: 'SDK Java (none)', conclusion: 'skipped' },
  { name: 'Managed Agent gate', conclusion: 'success' },
];

function mkRun(
  id,
  head_sha,
  status,
  conclusion,
  created_at,
  { event = 'push', head_branch = 'main' } = {},
) {
  return {
    id,
    head_sha,
    event,
    head_branch,
    run_attempt: 1,
    status,
    conclusion,
    created_at,
    html_url: `https://github.example/runs/${id}`,
  };
}

describe.skipIf(process.platform === 'win32')(
  'check-managed-agent-gate behavior and inherited Java coverage',
  () => {
    function runGateCheck({
      releaseSha = '1111111111111111111111111111111111111111',
      shaRuns = [],
      polledRun,
      pendingPolls = 0,
      runAfterJobs,
      mainRuns = [],
      runsBySha = {},
      commitsByCursor = null,
      jobsByRunId = {},
      failJobsForRunIds = [],
      failCompareForKeys = [],
      failRunsForShas = [],
      compareResponses = {},
      commitMessage = 'feat: normal commit',
      releaseRef = 'main',
      eventName = 'workflow_dispatch',
      isDryRun = 'false',
      forceSkipTests = 'false',
      apiExitCode = 0,
      extraEnv = {},
      cwd = null,
      useRealGit = false,
      gitScript = null,
    } = {}) {
      const dir = makeTempDir('gate-check-');
      const bin = join(dir, 'bin');
      const ghLog = join(dir, 'gh.log');
      mkdirSync(bin);

      const defaultCommits = [
        {
          sha: releaseSha,
          parents: mainRuns[0]?.head_sha ? [{ sha: mainRuns[0].head_sha }] : [],
        },
        ...(mainRuns[0]?.head_sha
          ? [{ sha: mainRuns[0].head_sha, parents: [] }]
          : []),
      ];

      const fxDir = join(dir, 'fx');
      mkdirSync(join(fxDir, 'jobs'), { recursive: true });
      mkdirSync(join(fxDir, 'commits'), { recursive: true });
      mkdirSync(join(fxDir, 'runs'), { recursive: true });
      mkdirSync(join(fxDir, 'compare'), { recursive: true });

      writeFileSync(
        join(fxDir, 'main-runs.json'),
        JSON.stringify({ workflow_runs: mainRuns }),
      );
      writeFileSync(
        join(fxDir, 'default-jobs.json'),
        JSON.stringify({ jobs: FAST_JOBS }),
      );
      writeFileSync(
        join(fxDir, 'runs', `${releaseSha}.json`),
        JSON.stringify({ workflow_runs: shaRuns }),
      );
      if (polledRun) {
        writeFileSync(
          join(fxDir, 'polled-run.json'),
          JSON.stringify(polledRun),
        );
        if (pendingPolls > 0 && shaRuns[0]) {
          writeFileSync(
            join(fxDir, 'pending-run.json'),
            JSON.stringify(shaRuns[0]),
          );
        }
        writeExecutable(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
      }
      if (runAfterJobs) {
        writeFileSync(
          join(fxDir, 'run-after-jobs.json'),
          JSON.stringify(runAfterJobs),
        );
      }
      for (const [sha, runs] of Object.entries(runsBySha)) {
        writeFileSync(
          join(fxDir, 'runs', `${sha}.json`),
          JSON.stringify({ workflow_runs: runs }),
        );
      }
      for (const [cursor, commits] of Object.entries(
        commitsByCursor ?? { [releaseSha]: defaultCommits },
      )) {
        writeFileSync(
          join(fxDir, 'commits', `${cursor}.json`),
          JSON.stringify(commits),
        );
      }
      for (const [id, jobs] of Object.entries(jobsByRunId)) {
        writeFileSync(
          join(fxDir, 'jobs', `${id}.json`),
          JSON.stringify({ jobs }),
        );
      }
      for (const id of failJobsForRunIds) {
        writeFileSync(join(fxDir, 'jobs', `${id}.fail`), '1');
      }
      for (const key of failCompareForKeys) {
        writeFileSync(join(fxDir, 'compare', `${key}.fail`), '1');
      }
      for (const sha of failRunsForShas) {
        writeFileSync(join(fxDir, 'runs', `${sha}.fail`), '1');
      }
      for (const [key, resp] of Object.entries(compareResponses)) {
        writeFileSync(
          join(fxDir, 'compare', `${key}.json`),
          JSON.stringify(resp),
        );
      }
      writeFileSync(join(dir, 'commit-msg.txt'), `${commitMessage}\n`);

      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "${apiExitCode}" != "0" ]]; then
  echo "simulated API failure" >&2
  exit ${apiExitCode}
fi
url="$2"
case "$url" in
  */runs/*/jobs*)
    id="\${url#*/runs/}"; id="\${id%%/jobs*}"
    if [[ -f "${fxDir}/jobs/\${id}.fail" ]]; then
      echo "simulated /jobs API failure" >&2
      exit 1
    fi
    if [[ -f "${fxDir}/jobs/\${id}.json" ]]; then
      cat "${fxDir}/jobs/\${id}.json"
    else
      cat "${fxDir}/default-jobs.json"
    fi
    ;;
  */actions/runs/[0-9]*)
    if [[ -f "${fxDir}/run-after-jobs.json" ]] && grep -Fq '/jobs?' "${ghLog}"; then
      cat "${fxDir}/run-after-jobs.json"
    elif [[ -f "${fxDir}/pending-run.json" ]]; then
      poll_count="$(grep -Ec '/actions/runs/[0-9]+$' "${ghLog}" || true)"
      if (( poll_count <= ${pendingPolls} )); then
        cat "${fxDir}/pending-run.json"
      else
        cat "${fxDir}/polled-run.json"
      fi
    else
      cat "${fxDir}/polled-run.json"
    fi
    ;;
  */compare/*)
    key="\${url#*/compare/}"
    if [[ -f "${fxDir}/compare/\${key}.fail" ]]; then
      echo "simulated compare API failure" >&2
      exit 1
    fi
    if [[ -f "${fxDir}/compare/\${key}.json" ]]; then
      cat "${fxDir}/compare/\${key}.json"
    else
      echo '{"status":"ahead","files":[]}'
    fi
    ;;
  */commits?sha=*)
    cur="\${url#*sha=}"; cur="\${cur%%&*}"
    if [[ -f "${fxDir}/commits/\${cur}.json" ]]; then
      cat "${fxDir}/commits/\${cur}.json"
    else
      echo '[]'
    fi
    ;;
  *head_sha=*)
    sha="\${url#*head_sha=}"; sha="\${sha%%&*}"
    if [[ -f "${fxDir}/runs/\${sha}.fail" ]]; then
      echo "simulated runs API failure" >&2
      exit 1
    fi
    if [[ -f "${fxDir}/runs/\${sha}.json" ]]; then
      cat "${fxDir}/runs/\${sha}.json"
    else
      echo '{"workflow_runs":[]}'
    fi
    ;;
  *)
    cat "${fxDir}/main-runs.json"
    ;;
esac
`,
      );
      if (!useRealGit) {
        writeExecutable(
          join(bin, 'git'),
          gitScript ??
            `#!/usr/bin/env bash
cat "${join(dir, 'commit-msg.txt')}"
`,
        );
      }

      const res = spawnSync(
        'bash',
        [releaseStepScriptPath, 'check-managed-agent-gate'],
        {
          cwd: cwd ?? dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            RELEASE_SHA: releaseSha,
            RELEASE_REF: releaseRef,
            GITHUB_EVENT_NAME: eventName,
            IS_DRY_RUN: isDryRun,
            FORCE_SKIP_TESTS: forceSkipTests,
            GATE_API_RETRY_SECONDS: '0',
            ...extraEnv,
          },
        },
      );
      const calls = (() => {
        try {
          return readFileSync(ghLog, 'utf8').trim();
        } catch {
          return '';
        }
      })();
      return { ...res, calls };
    }

    it('passes when the main push run for RELEASE_SHA executed SDK Java and succeeded', () => {
      const sha = '1111111111111111111111111111111111111111';
      const res = runGateCheck({
        releaseSha: sha,
        shaRuns: [
          mkRun(10, sha, 'completed', 'success', '2026-12-21T00:00:00Z'),
        ],
      });
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain('Managed Agent Java gate passed');
    });

    it('fails closed when RELEASE_SHA has a failing or in-progress run', () => {
      const sha = '1111111111111111111111111111111111111111';
      const failed = runGateCheck({
        releaseSha: sha,
        shaRuns: [
          mkRun(11, sha, 'completed', 'failure', '2026-12-21T00:00:00Z'),
        ],
      });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain('conclusion=failure');

      const running = runGateCheck({
        releaseSha: sha,
        shaRuns: [mkRun(12, sha, 'in_progress', null, '2026-12-21T00:00:00Z')],
      });
      expect(running.status).toBe(1);
      expect(running.stdout).toContain('status=in_progress');
    });

    it('waits for a pending scheduled release gate and accepts Java jobs retained by a partial rerun', () => {
      const sha = '1111111111111111111111111111111111111111';
      const pending = {
        ...mkRun(12, sha, 'in_progress', null, '2026-12-21T00:00:00Z'),
        run_attempt: 2,
      };
      const green = { ...pending, status: 'completed', conclusion: 'success' };
      const options = {
        eventName: 'schedule',
        shaRuns: [pending],
        polledRun: green,
      };
      const res = runGateCheck(options);
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain('Managed Agent Java gate passed');
      expect(res.calls).toContain('/actions/runs/12/jobs?');

      const rerun = runGateCheck({
        ...options,
        runAfterJobs: {
          ...green,
          run_attempt: 3,
          status: 'queued',
          conclusion: null,
        },
      });
      expect(rerun.status).toBe(1);
      expect(rerun.stdout).toContain('changed while verifying Java jobs');
    });

    it('waits past 10 minutes up to the 25-minute cap for queued scheduled gates and still fails closed past 50 polls', () => {
      const sha = '1111111111111111111111111111111111111111';
      const pending = mkRun(
        12,
        sha,
        'in_progress',
        null,
        '2026-12-29T16:57:30Z',
      );
      const green = { ...pending, status: 'completed', conclusion: 'success' };

      const pastTenMin = runGateCheck({
        eventName: 'schedule',
        shaRuns: [pending],
        polledRun: green,
        pendingPolls: 20,
      });
      expect(pastTenMin.status, pastTenMin.stderr + pastTenMin.stdout).toBe(0);
      expect(pastTenMin.stdout).toContain('Managed Agent Java gate passed');

      const onFinalPoll = runGateCheck({
        eventName: 'schedule',
        shaRuns: [pending],
        polledRun: green,
        pendingPolls: 49,
      });
      expect(onFinalPoll.status, onFinalPoll.stderr + onFinalPoll.stdout).toBe(
        0,
      );

      const timedOut = runGateCheck({
        eventName: 'schedule',
        shaRuns: [pending],
        polledRun: green,
        pendingPolls: 50,
      });
      expect(timedOut.status).toBe(1);
      expect(timedOut.stdout).toContain('status=in_progress');
      expect(timedOut.calls).not.toContain('/jobs?');
      const pollCalls = timedOut.calls
        .split('\n')
        .filter((line) => /\/actions\/runs\/12$/.test(line));
      expect(pollCalls).toHaveLength(50);
    });

    it.each([
      [
        'failed',
        { status: 'completed', conclusion: 'failure' },
        'conclusion=failure',
      ],
      [
        'rerun',
        { run_attempt: 2, status: 'completed', conclusion: 'success' },
        'changed identity',
      ],
      ['still queued', {}, 'status=queued'],
    ])('does not publish when a polled gate is %s', (_, update, error) => {
      const sha = '1111111111111111111111111111111111111111';
      const pending = mkRun(12, sha, 'queued', null, '2026-12-21T00:00:00Z');
      const res = runGateCheck({
        eventName: 'schedule',
        shaRuns: [pending],
        polledRun: { ...pending, ...update },
      });
      expect(res.status).toBe(1);
      expect(res.stdout + res.stderr).toContain(error);
      expect(res.calls).toContain('/actions/runs/12');
      expect(res.calls).not.toContain('/jobs?');
    });

    it('fails closed immediately when /jobs query fails instead of treating it as tier=none', () => {
      const shaHead = '1111111111111111111111111111111111111111';
      const shaMid = '2222222222222222222222222222222222222222';
      const shaJava = '3333333333333333333333333333333333333333';

      // Direct /jobs failure on RELEASE_SHA must fail closed without falling back.
      const headJobsFail = runGateCheck({
        releaseSha: shaHead,
        shaRuns: [
          mkRun(602, shaHead, 'completed', 'success', '2026-12-21T00:02:00Z'),
        ],
        mainRuns: [
          mkRun(600, shaJava, 'completed', 'success', '2026-12-21T00:00:00Z'),
        ],
        commitsByCursor: {
          [shaHead]: [
            { sha: shaHead, parents: [{ sha: shaJava }] },
            { sha: shaJava, parents: [] },
          ],
        },
        failJobsForRunIds: [602],
      });
      expect(headJobsFail.status).toBe(1);
      expect(headJobsFail.stderr).toContain('/runs/602/jobs');

      // Ancestor /jobs failure (HEAD=none, parent /jobs fails 3x, older Java run green) must fail closed.
      const ancestorJobsFail = runGateCheck({
        releaseSha: shaHead,
        shaRuns: [
          mkRun(602, shaHead, 'completed', 'success', '2026-12-21T00:02:00Z'),
        ],
        mainRuns: [
          mkRun(602, shaHead, 'completed', 'success', '2026-12-21T00:02:00Z'),
          mkRun(601, shaMid, 'completed', 'success', '2026-12-21T00:01:00Z'),
          mkRun(600, shaJava, 'completed', 'success', '2026-12-21T00:00:00Z'),
        ],
        commitsByCursor: {
          [shaHead]: [
            { sha: shaHead, parents: [{ sha: shaMid }] },
            { sha: shaMid, parents: [{ sha: shaJava }] },
            { sha: shaJava, parents: [] },
          ],
        },
        jobsByRunId: { 602: NONE_JOBS, 600: FAST_JOBS },
        failJobsForRunIds: [601],
      });
      expect(ancestorJobsFail.status).toBe(1);
      expect(ancestorJobsFail.stderr).toContain('/runs/601/jobs');
      expect(ancestorJobsFail.stdout).not.toContain('passed on first-parent');
    });

    it('blocks green tier=none commits over in-progress or failed Java ancestors and passes when ancestor passed with no Java diff', () => {
      const shaHead = '1111111111111111111111111111111111111111';
      const shaMid = '2222222222222222222222222222222222222222';
      const shaJava = '3333333333333333333333333333333333333333';
      const commitsByCursor = {
        [shaHead]: [
          { sha: shaHead, parents: [{ sha: shaMid }] },
          { sha: shaMid, parents: [{ sha: shaJava }] },
          { sha: shaJava, parents: [] },
        ],
      };

      const runWithJavaState = (status, conclusion) =>
        runGateCheck({
          releaseSha: shaHead,
          shaRuns: [
            mkRun(502, shaHead, 'completed', 'success', '2026-12-19T22:34:56Z'),
          ],
          mainRuns: [
            mkRun(502, shaHead, 'completed', 'success', '2026-12-19T22:34:56Z'),
            mkRun(501, shaMid, 'completed', 'success', '2026-12-19T22:32:00Z'),
            mkRun(500, shaJava, status, conclusion, '2026-12-19T22:29:17Z'),
          ],
          commitsByCursor,
          jobsByRunId: { 502: NONE_JOBS, 501: NONE_JOBS, 500: FAST_JOBS },
          compareResponses: {
            [`${shaJava}...${shaHead}`]: {
              status: 'ahead',
              files: [{ filename: 'packages/cli/src/voice.ts' }],
            },
          },
        });

      const inProgress = runWithJavaState('in_progress', null);
      expect(inProgress.status).toBe(1);
      expect(inProgress.stdout).toContain(shaJava);
      expect(inProgress.stdout).toContain('status=in_progress');

      const failed = runWithJavaState('completed', 'failure');
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain(shaJava);
      expect(failed.stdout).toContain('conclusion=failure');

      const passed = runWithJavaState('completed', 'success');
      expect(passed.status, passed.stderr + passed.stdout).toBe(0);
      expect(passed.stdout).toContain(
        `inherited Managed Agent Java gate passed on first-parent ancestor ${shaJava}`,
      );
    });

    it('rejects uncovered Java changes between a passing ancestor and RELEASE_SHA while allowing unrelated [skip ci] gaps', () => {
      const shaC = 'cccccccccccccccccccccccccccccccccccccccc';
      const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const commitsByCursor = {
        [shaC]: [
          { sha: shaC, parents: [{ sha: shaB }] },
          { sha: shaB, parents: [{ sha: shaA }] },
          { sha: shaA, parents: [] },
        ],
      };

      // A (Java green) -> B (modifies Java, NO gate record) -> C (tier=none green): must FAIL CLOSED.
      const uncoveredJava = runGateCheck({
        releaseSha: shaC,
        shaRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
        ],
        mainRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
          mkRun(700, shaA, 'completed', 'success', '2026-12-21T01:00:00Z'),
        ],
        commitsByCursor,
        jobsByRunId: { 702: NONE_JOBS, 700: FAST_JOBS },
        compareResponses: {
          [`${shaA}...${shaC}`]: {
            status: 'ahead',
            files: [
              {
                filename:
                  'packages/managed-agent-server/server/src/main/java/Foo.java',
              },
            ],
          },
        },
      });
      expect(uncoveredJava.status).toBe(1);
      expect(uncoveredJava.stdout).toContain(
        'Uncovered Java-affecting changes',
      );

      // Same missing-run B, but B only touched package.json ([skip ci] bump): must PASS.
      const unrelatedGap = runGateCheck({
        releaseSha: shaC,
        shaRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
        ],
        mainRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
          mkRun(700, shaA, 'completed', 'success', '2026-12-21T01:00:00Z'),
        ],
        commitsByCursor,
        jobsByRunId: { 702: NONE_JOBS, 700: FAST_JOBS },
        compareResponses: {
          [`${shaA}...${shaC}`]: {
            status: 'ahead',
            files: [{ filename: 'package.json' }],
          },
        },
      });
      expect(
        unrelatedGap.status,
        unrelatedGap.stderr + unrelatedGap.stdout,
      ).toBe(0);

      // Compare hitting GitHub's 300-file truncation limit must fail closed when local git fallback cannot fetch the commits.
      const truncated = runGateCheck({
        gitScript: `#!/usr/bin/env bash
if [[ "$1" == "fetch" ]]; then echo "simulated fetch failure" >&2; fi
exit 1
`,
        releaseSha: shaC,
        shaRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
        ],
        mainRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
          mkRun(700, shaA, 'completed', 'success', '2026-12-21T01:00:00Z'),
        ],
        commitsByCursor,
        jobsByRunId: { 702: NONE_JOBS, 700: FAST_JOBS },
        compareResponses: {
          [`${shaA}...${shaC}`]: {
            status: 'ahead',
            files: Array.from({ length: 300 }, (_, i) => ({
              filename: `docs/f${i}.md`,
            })),
          },
        },
      });
      expect(truncated.status).toBe(1);
      expect(truncated.stderr).toContain('simulated fetch failure');
      expect(truncated.stdout).toContain('could not fetch required commits');

      // Java file renamed out of a checked directory must be caught via previous_filename.
      const renamedJava = runGateCheck({
        releaseSha: shaC,
        shaRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
        ],
        mainRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
          mkRun(700, shaA, 'completed', 'success', '2026-12-21T01:00:00Z'),
        ],
        commitsByCursor,
        jobsByRunId: { 702: NONE_JOBS, 700: FAST_JOBS },
        compareResponses: {
          [`${shaA}...${shaC}`]: {
            status: 'ahead',
            files: [
              {
                filename: 'docs/Moved.md',
                previous_filename:
                  'packages/managed-agent-server/server/src/main/java/Foo.java',
              },
            ],
          },
        },
      });
      expect(renamedJava.status).toBe(1);
      expect(renamedJava.stdout).toContain('Uncovered Java-affecting changes');

      // Non-ahead/non-identical compare status must fail closed instead of verifying coverage.
      const badCompareStatus = runGateCheck({
        releaseSha: shaC,
        shaRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
        ],
        mainRuns: [
          mkRun(702, shaC, 'completed', 'success', '2026-12-21T01:02:00Z'),
          mkRun(700, shaA, 'completed', 'success', '2026-12-21T01:00:00Z'),
        ],
        commitsByCursor,
        jobsByRunId: { 702: NONE_JOBS, 700: FAST_JOBS },
        compareResponses: {
          [`${shaA}...${shaC}`]: { status: 'diverged', files: [] },
        },
      });
      expect(badCompareStatus.status).toBe(1);
      expect(badCompareStatus.stdout).toContain('Unexpected compare status');
    });

    it('paginates first-parent history past 30 pushes, skips pure-doc tier=none runs, and fails closed if none executed Java', () => {
      const shaHead = '1111111111111111111111111111111111111111';
      const shaDoc = '2222222222222222222222222222222222222222';
      const shaJava = '3333333333333333333333333333333333333333';
      // 30 unrelated newer runs on main (simulating RELEASE_SHA >30 pushes behind main tip).
      const newerMainRuns = Array.from({ length: 30 }, (_, i) =>
        mkRun(
          900 + i,
          `${String(i).padStart(40, '9')}`,
          'completed',
          'success',
          '2026-12-21T10:00:00Z',
        ),
      );

      // Page 1 covers shaHead -> shaDoc; Page 2 starts at shaJava.
      const pagedCommits = {
        [shaHead]: [
          { sha: shaHead, parents: [{ sha: shaDoc }] },
          { sha: shaDoc, parents: [{ sha: shaJava }] },
        ],
        [shaJava]: [{ sha: shaJava, parents: [] }],
      };

      const foundOnPage2 = runGateCheck({
        releaseSha: shaHead,
        shaRuns: [
          mkRun(802, shaHead, 'completed', 'success', '2026-12-10T00:02:00Z'),
        ],
        mainRuns: newerMainRuns,
        runsBySha: {
          [shaDoc]: [
            mkRun(801, shaDoc, 'completed', 'success', '2026-12-10T00:01:00Z'),
          ],
          [shaJava]: [
            // Non-main PR run must be ignored; real main push run 800 is verified.
            mkRun(
              899,
              shaJava,
              'completed',
              'success',
              '2026-12-10T00:00:30Z',
              {
                event: 'pull_request',
                head_branch: 'feat/x',
              },
            ),
            mkRun(800, shaJava, 'completed', 'success', '2026-12-10T00:00:00Z'),
          ],
        },
        commitsByCursor: pagedCommits,
        jobsByRunId: { 802: NONE_JOBS, 801: NONE_JOBS, 800: FAST_JOBS },
        compareResponses: {
          [`${shaJava}...${shaHead}`]: {
            status: 'ahead',
            files: [{ filename: 'packages/managed-agent-server/README.md' }],
          },
        },
      });
      expect(
        foundOnPage2.status,
        foundOnPage2.stderr + foundOnPage2.stdout,
      ).toBe(0);
      expect(foundOnPage2.stdout).toContain(`ancestor ${shaJava} (run 800:`);

      // If even shaJava only ran tier=none (no executed Java gate anywhere), must fail closed
      // regardless of whether ref was passed as 'main' or as the full 40-char commit SHA.
      for (const releaseRef of ['main', shaHead]) {
        const allNone = runGateCheck({
          releaseSha: shaHead,
          releaseRef,
          shaRuns: [
            mkRun(802, shaHead, 'completed', 'success', '2026-12-10T00:02:00Z'),
          ],
          mainRuns: newerMainRuns,
          runsBySha: {
            [shaDoc]: [
              mkRun(
                801,
                shaDoc,
                'completed',
                'success',
                '2026-12-10T00:01:00Z',
              ),
            ],
            [shaJava]: [
              mkRun(
                800,
                shaJava,
                'completed',
                'success',
                '2026-12-10T00:00:00Z',
              ),
            ],
          },
          commitsByCursor: pagedCommits,
          jobsByRunId: { 802: NONE_JOBS, 801: NONE_JOBS, 800: NONE_JOBS },
        });
        expect(allNone.status, `releaseRef=${releaseRef}`).toBe(1);
        expect(allNone.stdout, `releaseRef=${releaseRef}`).toContain(
          'executing SDK Java (fast|full)',
        );
      }
    });

    it('handles [skip ci] commits on main, non-main refs, dry_run, force_skip_tests, and API failures', () => {
      const shaHead = '1111111111111111111111111111111111111111';
      const shaParent = '2222222222222222222222222222222222222222';

      const skipCiGreen = runGateCheck({
        releaseSha: shaHead,
        shaRuns: [],
        commitMessage: 'chore(release): v0.30.9 [skip ci]',
        mainRuns: [
          mkRun(20, shaParent, 'completed', 'success', '2026-12-21T00:00:00Z'),
        ],
        compareResponses: {
          [`${shaParent}...${shaHead}`]: {
            status: 'ahead',
            files: [{ filename: 'package.json' }],
          },
        },
      });
      expect(skipCiGreen.status, skipCiGreen.stderr + skipCiGreen.stdout).toBe(
        0,
      );
      expect(skipCiGreen.stdout).toContain('skip-CI directive');

      const skipCiRed = runGateCheck({
        releaseSha: shaHead,
        shaRuns: [],
        commitMessage: 'chore(release): v0.30.9 [skip ci]',
        mainRuns: [
          mkRun(21, shaParent, 'completed', 'failure', '2026-12-21T00:00:00Z'),
        ],
      });
      expect(skipCiRed.status).toBe(1);
      expect(skipCiRed.stdout).toContain('conclusion=failure');

      const missingOnMain = runGateCheck({ shaRuns: [], releaseRef: 'main' });
      expect(missingOnMain.status).toBe(1);
      expect(missingOnMain.stdout).toContain('No managed-agent-gate.yml run');

      // Full 40-char SHA of a main commit with zero runs must fail closed identically to ref=main.
      const missingMainBySha = runGateCheck({
        releaseSha: shaHead,
        releaseRef: shaHead,
        shaRuns: [],
        compareResponses: {
          [`main...${shaHead}`]: { status: 'behind', files: [] },
        },
      });
      expect(missingMainBySha.status).toBe(1);
      expect(missingMainBySha.stdout).toContain(
        'No managed-agent-gate.yml run',
      );

      // Full 40-char SHA of a [skip ci] commit on main must enter the inherited Java gate check.
      const skipCiByShaRed = runGateCheck({
        releaseSha: shaHead,
        releaseRef: shaHead,
        shaRuns: [],
        commitMessage: 'chore(release): v0.30.9 [skip ci]',
        mainRuns: [
          mkRun(22, shaParent, 'completed', 'failure', '2026-12-21T00:00:00Z'),
        ],
        compareResponses: {
          [`main...${shaHead}`]: { status: 'identical', files: [] },
        },
      });
      expect(skipCiByShaRed.status).toBe(1);
      expect(skipCiByShaRed.stdout).toContain('conclusion=failure');

      const skipCiByShaGreen = runGateCheck({
        releaseSha: shaHead,
        releaseRef: shaHead,
        shaRuns: [],
        commitMessage: 'chore(release): v0.30.9 [skip ci]',
        mainRuns: [
          mkRun(23, shaParent, 'completed', 'success', '2026-12-21T00:00:00Z'),
        ],
        compareResponses: {
          [`main...${shaHead}`]: { status: 'identical', files: [] },
          [`${shaParent}...${shaHead}`]: {
            status: 'ahead',
            files: [{ filename: 'package.json' }],
          },
        },
      });
      expect(
        skipCiByShaGreen.status,
        skipCiByShaGreen.stderr + skipCiByShaGreen.stdout,
      ).toBe(0);
      expect(skipCiByShaGreen.stdout).toContain('skip-CI directive');

      // [skip ci] on main with zero ancestor Java gates must fail closed.
      const skipCiNoAncestor = runGateCheck({
        releaseSha: shaHead,
        releaseRef: 'main',
        shaRuns: [],
        commitMessage: 'chore(release): v0.30.9 [skip ci]',
        mainRuns: [],
      });
      expect(skipCiNoAncestor.status).toBe(1);
      expect(skipCiNoAncestor.stdout).toContain(
        'executing SDK Java (fast|full)',
      );

      // ref=main must reject a commit that only has a pull_request run (no main push run).
      const mainPrOnly = runGateCheck({
        releaseSha: shaHead,
        releaseRef: 'main',
        shaRuns: [
          mkRun(24, shaHead, 'completed', 'success', '2026-12-21T00:00:00Z', {
            event: 'pull_request',
            head_branch: 'feat/x',
          }),
        ],
      });
      expect(mainPrOnly.status).toBe(1);
      expect(mainPrOnly.stdout).toContain('No managed-agent-gate.yml run');

      const hotfix = runGateCheck({
        releaseSha: shaHead,
        shaRuns: [],
        releaseRef: 'release/v0.30.9-hotfix',
        compareResponses: {
          [`main...${shaHead}`]: { status: 'diverged', files: [] },
        },
      });
      expect(hotfix.status, hotfix.stderr + hotfix.stdout).toBe(0);
      expect(hotfix.stdout).toContain('non-main ref');

      const dry = runGateCheck({ isDryRun: 'true' });
      expect(dry.status).toBe(0);
      expect(dry.calls).toBe('');

      const forced = runGateCheck({ forceSkipTests: 'true' });
      expect(forced.status).toBe(0);
      expect(forced.calls).toBe('');
      expect(forced.stdout).toContain('force_skip_tests=true');

      const apiErr = runGateCheck({ apiExitCode: 1 });
      expect(apiErr.status).toBe(1);
      expect(apiErr.calls.split('\n')).toHaveLength(3);
    });

    it('classifies non-main ahead refs, rejects unknown compare statuses, and fails closed on compare or ancestor-run query errors', () => {
      const shaHead = '1111111111111111111111111111111111111111';
      const shaParent = '2222222222222222222222222222222222222222';

      const nonMainAhead = runGateCheck({
        releaseSha: shaHead,
        releaseRef: 'v0.30.9-hotfix',
        shaRuns: [],
        compareResponses: {
          [`main...${shaHead}`]: { status: 'ahead', files: [] },
        },
      });
      expect(
        nonMainAhead.status,
        nonMainAhead.stderr + nonMainAhead.stdout,
      ).toBe(0);
      expect(nonMainAhead.stdout).toContain('non-main ref');

      const unknownCompare = runGateCheck({
        releaseSha: shaHead,
        releaseRef: shaHead,
        shaRuns: [],
        compareResponses: {
          [`main...${shaHead}`]: { status: 'unexpected', files: [] },
        },
      });
      expect(unknownCompare.status).toBe(1);
      expect(unknownCompare.stdout).toContain(
        "Unexpected compare status 'unexpected'",
      );

      const compareApiFailure = runGateCheck({
        releaseSha: shaHead,
        releaseRef: shaHead,
        shaRuns: [],
        failCompareForKeys: [`main...${shaHead}`],
      });
      expect(compareApiFailure.status).toBe(1);
      expect(compareApiFailure.stderr).toContain(
        `Could not verify Managed Agent gate status via repos/QwenLM/qwen-code/compare/main...${shaHead}`,
      );

      const ancestorRunFailure = runGateCheck({
        releaseSha: shaHead,
        releaseRef: 'v0.30.9-hotfix',
        shaRuns: [
          mkRun(702, shaHead, 'completed', 'success', '2026-12-21T00:02:00Z', {
            event: 'push',
            head_branch: 'release/v0.30.9-hotfix',
          }),
        ],
        commitsByCursor: {
          [shaHead]: [
            { sha: shaHead, parents: [{ sha: shaParent }] },
            { sha: shaParent, parents: [] },
          ],
        },
        jobsByRunId: { 702: NONE_JOBS },
        failRunsForShas: [shaParent],
        compareResponses: {
          [`main...${shaHead}`]: { status: 'ahead', files: [] },
        },
        extraEnv: { GATE_ALWAYS_QUERY_ANCESTOR_RUNS: 'true' },
      });
      expect(ancestorRunFailure.status).toBe(1);
      expect(ancestorRunFailure.stderr).toContain(
        `Could not verify Managed Agent gate status via repos/QwenLM/qwen-code/actions/workflows/managed-agent-gate.yml/runs?head_sha=${shaParent}`,
      );
      expect(ancestorRunFailure.stdout).not.toContain('passed on first-parent');
    });

    it('falls back to local git diff when compare hits the 300-file cap and stays fail-closed on Java diffs or git errors', () => {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      };
      const runGit = (repoDir, args) => {
        const res = spawnSync('git', args, {
          cwd: repoDir,
          encoding: 'utf8',
          env: gitEnv,
        });
        expect(res.status, `git ${args.join(' ')}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      const root = makeTempDir('gate-git-fallback-');
      const bareDir = join(root, 'origin.git');
      const seedDir = join(root, 'seed');
      mkdirSync(bareDir);
      mkdirSync(seedDir);

      runGit(bareDir, ['init', '--bare']);
      runGit(bareDir, [
        'config',
        'uploadpack.allowReachableSHA1InWant',
        'true',
      ]);
      runGit(seedDir, ['init', '-b', 'main']);
      runGit(seedDir, ['remote', 'add', 'origin', bareDir]);

      const javaFile =
        'packages/managed-agent-server/server/src/main/java/Foo.java';
      mkdirSync(
        join(seedDir, 'packages/managed-agent-server/server/src/main/java'),
        {
          recursive: true,
        },
      );
      writeFileSync(join(seedDir, javaFile), 'class Foo {}\n');
      runGit(seedDir, ['add', '.']);
      runGit(seedDir, ['commit', '-m', 'chore: initial java']);
      const shaAncestor = runGit(seedDir, ['rev-parse', 'HEAD']);

      mkdirSync(join(seedDir, 'packages/cli/src/batch'), { recursive: true });
      for (let i = 0; i < 305; i++) {
        writeFileSync(
          join(seedDir, `packages/cli/src/batch/file-${i}.ts`),
          `export const v${i} = ${i};\n`,
        );
      }
      runGit(seedDir, ['add', '.']);
      runGit(seedDir, ['commit', '-m', 'feat(cli): touch 305 non-java files']);
      const shaNonJava = runGit(seedDir, ['rev-parse', 'HEAD']);
      runGit(seedDir, ['push', 'origin', 'main']);

      runGit(seedDir, ['checkout', '-b', 'renamed-java']);
      mkdirSync(join(seedDir, 'docs'), { recursive: true });
      runGit(seedDir, ['mv', javaFile, 'docs/Moved.md']);
      runGit(seedDir, ['commit', '-m', 'refactor: move java file out']);
      const shaRenamedJava = runGit(seedDir, ['rev-parse', 'HEAD']);
      runGit(seedDir, ['push', 'origin', 'renamed-java']);

      const truncatedFiles = Array.from({ length: 300 }, (_, i) => ({
        filename: `packages/cli/src/batch/file-${i}.ts`,
      }));
      const runTruncatedFallback = (headSha, commits, opts) =>
        runGateCheck({
          releaseSha: headSha,
          shaRuns: [
            mkRun(802, headSha, 'completed', 'success', '2026-12-21T01:02:00Z'),
          ],
          mainRuns: [
            mkRun(802, headSha, 'completed', 'success', '2026-12-21T01:02:00Z'),
            mkRun(
              800,
              shaAncestor,
              'completed',
              'success',
              '2026-12-21T01:00:00Z',
            ),
          ],
          commitsByCursor: { [headSha]: commits },
          jobsByRunId: { 802: NONE_JOBS, 800: FAST_JOBS },
          compareResponses: {
            [`${shaAncestor}...${headSha}`]: {
              status: 'ahead',
              files: truncatedFiles,
            },
          },
          ...opts,
        });
      const cloneShallow = (name, branch) => {
        const dest = join(root, name);
        runGit(root, [
          'clone',
          '--no-local',
          '--depth=1',
          '--branch',
          branch,
          bareDir,
          dest,
        ]);
        return dest;
      };
      const nonJavaCommits = [
        { sha: shaNonJava, parents: [{ sha: shaAncestor }] },
        { sha: shaAncestor, parents: [] },
      ];

      // 1. Shallow clone missing shaAncestor: fetches ancestor and passes when >300 changed files are non-Java.
      const nonJavaPass = runTruncatedFallback(shaNonJava, nonJavaCommits, {
        cwd: cloneShallow('shallow-non-java', 'main'),
        useRealGit: true,
      });
      expect(nonJavaPass.status, nonJavaPass.stderr + nonJavaPass.stdout).toBe(
        0,
      );
      expect(nonJavaPass.stdout).toContain('falling back to local git diff');
      expect(nonJavaPass.stdout).toContain(
        `inherited Managed Agent Java gate passed on first-parent ancestor ${shaAncestor}`,
      );

      // 2. Shallow clone with a Java file renamed out among >300 files: must fail closed.
      const renamedJavaFail = runTruncatedFallback(
        shaRenamedJava,
        [
          { sha: shaRenamedJava, parents: [{ sha: shaNonJava }] },
          ...nonJavaCommits,
        ],
        {
          cwd: cloneShallow('shallow-renamed', 'renamed-java'),
          useRealGit: true,
        },
      );
      expect(renamedJavaFail.status).toBe(1);
      expect(renamedJavaFail.stdout).toContain(
        'Uncovered Java-affecting changes',
      );

      // 3. Local git diff failure when both commits resolve must fail closed (never treat empty output as none).
      const gitDiffFail = runTruncatedFallback(shaNonJava, nonJavaCommits, {
        gitScript: `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "rev-parse" ]]; then arg="\${!#}"; printf '%s\\n' "\${arg%"^{commit}"}"; exit 0; fi
if [[ "$1" == "diff" ]]; then echo "simulated git diff failure" >&2; exit 1; fi
exit 1
`,
      });
      expect(gitDiffFail.status).toBe(1);
      expect(gitDiffFail.stdout).toContain('local git diff failed');
    });
  },
);
