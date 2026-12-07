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

const releaseStepScriptAbsolutePath = join(
  process.cwd(),
  '.github/scripts/run-release-step.sh',
);

const workflows = [
  {
    path: '.github/workflows/release-vscode-companion.yml',
    titlePrefix: 'VSCode IDE Companion Release Failed for ',
    publishCondition: "needs.prepare.outputs.is_dry_run == 'false'",
  },
  {
    path: '.github/workflows/release-chrome-extension.yml',
    titlePrefix: 'Chrome extension release failed for ',
    publishCondition: "needs.build.outputs.should_publish == 'true'",
  },
];

describe.each(workflows)('$path failure reporting', ({ path, ...meta }) => {
  const { titlePrefix, publishCondition } = meta;
  const yml = parse(readFileSync(path, 'utf8'));

  it('files an issue for a failure but not for a cancelled run', () => {
    const job = yml.jobs['report-failure'];
    expect(job.if).toContain('always()');
    expect(job.if).toContain("needs.build.result == 'failure'");
    expect(job.if).toContain("needs.publish.result == 'failure'");
    // A cancelled run ships nothing and must not file an issue (#15840).
    expect(job.if).not.toContain("'cancelled'");
  });

  it('closes the issue an earlier attempt filed once a re-run passes', () => {
    const job = yml.jobs['reconcile-failure'];
    // report-failure is skipped on a passing re-run, so the close path has to
    // be a sibling gated on success rather than a step inside it.
    expect(job.if).toContain('always()');
    expect(job.if).toContain("needs.build.result == 'success'");
    expect(job.if).toContain("needs.publish.result == 'success'");
    expect(job.if.split(/\s*&&\s*/)).toContain(publishCondition);
    expect(job.permissions).toEqual({ contents: 'read', issues: 'write' });

    const checkout = job.steps.find(
      (step) => step.name === 'Checkout release workflow scripts',
    );
    // The shared script is pinned to the workflow's own commit.
    expect(checkout.with.ref).toBe('${{ github.workflow_sha }}');
    expect(checkout.with.path).toBe('.release-workflow');

    const step = job.steps.find(
      (entry) => entry.name === 'Close the issue an earlier attempt filed',
    );
    expect(step.run).toBe(
      '.release-workflow/.github/scripts/run-release-step.sh reconcile-failure',
    );
    expect(step.env.FAILURE_TITLE_PREFIX).toBe(titlePrefix);
    // A reconciliation failure must never turn a shipped release red.
    expect(step['continue-on-error']).toBe(true);

    // The reader's prefix has to be the one the notifier actually writes, or
    // the close silently matches nothing and the stale issue stays open. Take
    // it from the notifier's own `--title` rather than restating the literal a
    // third time.
    const notifier = yml.jobs['report-failure'].steps.find(
      (entry) => entry.name === 'Create failure issue',
    );
    const title = notifier.run.match(/--title "([^"]*)"/)?.[1];
    expect(title, notifier.run).toBeDefined();
    expect(title.startsWith(titlePrefix), title).toBe(true);

    // The prefix alone is not the contract: `run-release-step.sh` filters on
    // `startswith(prefix + version + " on ")`, so a title that stops before
    // the version, or separates it with something other than " on ", closes
    // nothing while both suites stay green. The notifier interpolates its
    // version variable with or without a `:-unknown` default, so accept both.
    expect(title.slice(titlePrefix.length)).toMatch(
      /^\$\{RELEASE_VERSION(?::-unknown)?\} on \$\(date \+'%Y-%m-%d'\)$/,
    );
    // Both sides must read the same version variable, or the reader looks for
    // a value the writer never wrote.
    const reconcileStep = yml.jobs['reconcile-failure'].steps.find(
      (entry) => entry.name === 'Close the issue an earlier attempt filed',
    );
    expect(notifier.env.RELEASE_VERSION).toBe(
      reconcileStep.env.RELEASE_VERSION,
    );
  });
});

describe('release-vscode-companion install retry', () => {
  const yml = parse(
    readFileSync('.github/workflows/release-vscode-companion.yml', 'utf8'),
  );
  const installStep = (job) =>
    yml.jobs[job].steps.find((step) => step.name === 'Install Dependencies');
  // Derive the installing jobs from the command instead of hardcoding them: a
  // new job that adds its own bare `corepack pnpm install` must redden here,
  // not in a main-branch release run that loses `publish`. The sibling e2e
  // suite derives and pins its install-job set the same way.
  const installingJobs = Object.entries(yml.jobs)
    .filter(([, job]) =>
      (job.steps ?? []).some(
        (step) =>
          typeof step.run === 'string' &&
          step.run.includes('corepack pnpm install'),
      ),
    )
    .map(([jobName]) => jobName)
    .sort();

  it('wraps both install steps in the bounded retry', () => {
    // Run 47863353815 lost the 0.29.6 publish to a single ConnectTimeoutError
    // raised while corepack fetched pnpm itself (#19429). Both jobs install and
    // `build` carries every matrix leg, so a bare install in either is a
    // release one registry blip can sink. Fragment pins, matching
    // e2e-workflow.test.js: a formatting-only rewrite stays green, dropping the
    // loop, the backoff or the failure exit does not.
    expect(installingJobs).toEqual(['build', 'prepare']);
    for (const job of installingJobs) {
      const step = installStep(job);
      expect(step, job).toBeDefined();
      expect(step.run, job).toContain('for attempt in 1 2 3; do');
      expect(step.run, job).toContain(
        'if corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only; then',
      );
      expect(step.run, job).toContain('if [[ "${attempt}" != "1" ]]; then');
      expect(step.run, job).toContain('echo "::warning::corepack pnpm install');
      expect(step.run, job).toContain('if [[ "${attempt}" == "3" ]]; then');
      expect(step.run, job).toContain('break');
      expect(step.run, job).toContain('exit 1');
      expect(step.run, job).toContain('sleep $((attempt * 15))');
      // The defect is a bare install line outside the loop.
      expect(step.run, job).not.toMatch(/^\s*corepack pnpm install/m);
    }
    // `build` aliases `prepare`'s anchored step, so replacing the alias with a
    // hand-written step cannot quietly drop the retry from the matrix legs.
    expect(installStep('build')).toEqual(installStep('prepare'));
  });

  it('runs the loop under bash on every leg', () => {
    // The build matrix includes windows-latest, whose default shell is pwsh and
    // which cannot parse this loop. Resolve through the defaults the way the
    // runner does rather than pinning one spelling of the setting.
    for (const job of installingJobs) {
      const shell =
        installStep(job).shell ??
        yml.jobs[job].defaults?.run?.shell ??
        yml.defaults?.run?.shell;
      expect(shell, job).toBe('bash');
    }
  });
});

describe('reconcile-failure title matching', () => {
  it.skipIf(process.platform === 'win32')(
    'closes only the issue matching the given prefix and version',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'release-fanout-'));
      const bin = join(directory, 'bin');
      const ghLog = join(directory, 'gh-calls');
      const issues = join(directory, 'issues.json');
      mkdirSync(bin);
      writeFileSync(
        issues,
        JSON.stringify([
          {
            number: 303,
            url: 'https://github.example/QwenLM/qwen-code/issues/303',
            labels: [],
            author: { login: 'app/github-actions' },
            title:
              'Chrome extension release failed for v1.2.3-nightly.20261028 on 2026-10-28',
          },
          {
            number: 101,
            url: 'https://github.example/QwenLM/qwen-code/issues/101',
            labels: [],
            author: { login: 'app/github-actions' },
            title:
              'VSCode IDE Companion Release Failed for v1.2.3 on 2026-10-28',
          },
          {
            number: 202,
            url: 'https://github.example/QwenLM/qwen-code/issues/202',
            labels: [],
            author: { login: 'app/github-actions' },
            title: 'Chrome extension release failed for v1.2.3 on 2026-10-28',
          },
        ]),
      );
      writeFileSync(
        join(bin, 'gh'),
        '#!/bin/sh\n' +
          'printf "%s\\n" "$*" >> "$GH_CALL_LOG"\n' +
          'if [ "$1" = issue ] && [ "$2" = list ]; then\n' +
          '  cat "$GH_ISSUES"\n' +
          '  exit 0\n' +
          'fi\n' +
          'if [ "$1" = issue ] && [ "$2" = edit ]; then\n' +
          '  exit 1\n' +
          'fi\n' +
          'exit 0\n',
        { mode: 0o755 },
      );
      try {
        const result = spawnSync(
          'bash',
          [releaseStepScriptAbsolutePath, 'reconcile-failure'],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              GH_CALL_LOG: ghLog,
              GH_ISSUES: issues,
              GH_REPO: 'QwenLM/qwen-code',
              RELEASE_VERSION: 'v1.2.3',
              FAILURE_TITLE_PREFIX: 'Chrome extension release failed for ',
              DETAILS_URL: 'https://github.example/run/1',
              RUN_ATTEMPT: '2',
            },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        const calls = readFileSync(ghLog, 'utf8');
        expect(calls).toContain('issue close 202');
        expect(calls).not.toContain('issue close 101');
        expect(calls).not.toContain('issue close 303');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
