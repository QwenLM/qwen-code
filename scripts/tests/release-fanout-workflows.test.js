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
  {
    path: '.github/workflows/desktop-release.yml',
    titlePrefix: 'Desktop Release Failed for ',
    publishCondition: "github.event_name != 'workflow_call'",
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
    expect(job.permissions).toEqual({
      contents: 'read',
      issues: 'write',
      'pull-requests': 'read',
    });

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

  // Fail closed on the `pnpm` token, not on an enumerated install spelling:
  // the ways shell can write the command cannot be listed against a regex.
  // Ban `pnpm` outright so `pnpm i`, `corepack pnpm -C ../.. install` and any
  // other spelling redden unless it is exactly one of the two retried lines
  // below. The install line is matched exactly, not by prefix — a prefix
  // exempts any line that opens with it, so a bare install appended after
  // `then` would ride the exemption unread. Full-line `#` comments never
  // execute and are dropped on physical lines first, so a comment ending in
  // `\` cannot fold onto the install it precedes and hide it. `npm install -g`
  // installs global tools (vsce, ovsx), not the dependency tree whose bare
  // install sank #19429, so it stays outside this gate.
  const retriedInstallLines = [
    'if corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only; then',
    'echo "::warning::corepack pnpm install failed $((attempt - 1)) time(s) before the retry absorbed it — this step also runs prepare\'s build, so check the failure class before counting it toward #11726."',
  ];
  const installCommand = /\bpnpm\b/;
  const findUnretriedInstalls = (jobs) =>
    Object.entries(jobs).flatMap(([jobName, job]) =>
      (job.steps ?? [])
        .filter(
          (step) =>
            typeof step.run === 'string' &&
            step.run
              .split('\n')
              .filter((line) => !line.trimStart().startsWith('#'))
              .some(
                (line) =>
                  installCommand.test(line) &&
                  !retriedInstallLines.includes(line.trimStart()),
              ),
        )
        .map((step) => `${jobName}/${step.name ?? '(unnamed)'}`),
    );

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

  it('retries every pnpm install run body, whatever the step is named', () => {
    // The `installingJobs` derivation and the fragment loop pin the two known
    // install steps; only this command scan is fail-closed. A bare install
    // hidden under another step name or spelled without `corepack` must redden
    // here, not in a main-branch release run that loses `publish`.
    expect(findUnretriedInstalls(yml.jobs)).toEqual([]);
  });

  it('flags an unretried install however shell spells it', () => {
    // Each synthetic body slipped an earlier guard shape — a whole-body
    // exemption for the retry loop let a trailing bare install ride it, and
    // the rest never open their install line or spell `pnpm install`
    // contiguously. `build` is overridden by a copy carrying a bare install
    // appended after `done`, the shape a body-level exemption pardons unread.
    // A comment-only mention stays unflagged because it never executes.
    const jobs = {
      prepare: { steps: [installStep('prepare')] },
      build: {
        steps: [
          {
            name: 'Install Dependencies',
            run: `${installStep('prepare').run}\ncd integration-tests && pnpm install`,
          },
        ],
      },
      synthetic: {
        steps: [
          {
            name: 'Install integration dependencies',
            run: 'cd integration-tests && pnpm install',
          },
          { name: 'Time the install', run: 'time pnpm install' },
          {
            name: 'Retry the install once',
            run: 'for attempt in 1; do pnpm install --prefer-offline; done',
          },
          {
            name: 'Mention the recipe',
            run: '# pnpm install is retried elsewhere\necho done',
          },
          {
            name: 'Install a parent workspace',
            run: 'corepack pnpm -C ../.. install --frozen-lockfile',
          },
          {
            name: 'Install one workspace',
            run: 'corepack pnpm --filter @qwen-code/audio-capture install --frozen-lockfile',
          },
          {
            name: 'Install wrapped across lines',
            run: 'corepack pnpm \\\n  install --frozen-lockfile',
          },
          {
            name: 'Append a bare install after the retried install line',
            run: 'if corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only; then cd integration-tests && pnpm install; fi',
          },
          {
            name: 'Spell the install with the pnpm i alias',
            run: 'corepack pnpm i --frozen-lockfile',
          },
          {
            name: 'Hide an install behind a comment ending in backslash',
            run: '# the bare install below is retried \\\npnpm install',
          },
        ],
      },
    };
    expect(findUnretriedInstalls(jobs)).toEqual([
      'build/Install Dependencies',
      'synthetic/Install integration dependencies',
      'synthetic/Time the install',
      'synthetic/Retry the install once',
      'synthetic/Install a parent workspace',
      'synthetic/Install one workspace',
      'synthetic/Install wrapped across lines',
      'synthetic/Append a bare install after the retried install line',
      'synthetic/Spell the install with the pnpm i alias',
      'synthetic/Hide an install behind a comment ending in backslash',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'retries a failed install and exits 1 only after the third attempt',
    () => {
      // The fragment pins are substring-only, so a `break` moved out of the
      // `if corepack …` body (a plausible merge-conflict resolution) keeps
      // them green while the retry silently becomes one attempt that exits 0.
      // Executing the real loop body closes that gap, mirroring
      // scripts/tests/sdk-java-workflow.test.js: `failures` is the first
      // attempt that succeeds, so 1 = first-try success, 2 = one retry, and
      // 4 = all three attempts fail.
      const runInstall = (failures) =>
        spawnSync(
          'bash',
          [
            '--noprofile',
            '--norc',
            '-e',
            '-o',
            'pipefail',
            '-c',
            [
              'attempts=0',
              `corepack() {
                attempts=$((attempts + 1))
                echo "ATTEMPT $attempts"
                if (( attempts < ${failures} )); then return 1; fi
                return 0
              }`,
              'sleep() { echo "SLEEP $1"; }',
              installStep('prepare').run,
            ].join('\n'),
          ],
          { encoding: 'utf8' },
        );

      const absorbed = runInstall(2);
      expect(absorbed.error).toBeUndefined();
      expect(absorbed.status, absorbed.stderr).toBe(0);
      expect(absorbed.stdout.match(/ATTEMPT/g)).toHaveLength(2);
      expect(absorbed.stdout).toContain('SLEEP 15');
      expect(absorbed.stdout).toContain('failed 1 time(s)');

      const firstTry = runInstall(1);
      expect(firstTry.status, firstTry.stderr).toBe(0);
      expect(firstTry.stdout.match(/ATTEMPT/g)).toHaveLength(1);
      expect(firstTry.stdout).not.toContain('::warning::');
      expect(firstTry.stdout).not.toContain('SLEEP');

      const exhausted = runInstall(4);
      expect(exhausted.error).toBeUndefined();
      expect(exhausted.status, exhausted.stderr).toBe(1);
      expect(exhausted.stdout.match(/ATTEMPT/g)).toHaveLength(3);
      expect(exhausted.stdout).toContain('SLEEP 30');
      expect(exhausted.stdout).not.toContain('::warning::');
    },
  );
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
          'if [ "$1" = api ] && [ "$2" = graphql ]; then\n' +
          '  printf \'%s\\n\' \'{"data":{"repository":{"issue":{"timelineItems":{"pageInfo":{"hasPreviousPage":false},"nodes":[]}}}}}\'\n' +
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
        expect(calls).toContain('number=202');
        expect(calls).not.toContain('number=101');
        expect(calls).not.toContain('number=303');
        expect(calls).toContain('issue close 202');
        expect(calls).not.toContain('issue close 101');
        expect(calls).not.toContain('issue close 303');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

describe('release-vscode-companion credential scoping (Batch 0)', () => {
  const yml = parse(
    readFileSync('.github/workflows/release-vscode-companion.yml', 'utf8'),
  );

  it('does not inject model credentials into any job', () => {
    const jobsText = JSON.stringify(yml.jobs);
    expect(jobsText).not.toContain('OPENAI_API_KEY');
    expect(jobsText).not.toContain('OPENAI_BASE_URL');
    expect(jobsText).not.toContain('OPENAI_MODEL');
  });

  it('does not inject model credentials through workflow-level env', () => {
    const workflowEnvText = JSON.stringify(yml.env ?? {});
    expect(workflowEnvText).not.toContain('OPENAI_API_KEY');
    expect(workflowEnvText).not.toContain('OPENAI_BASE_URL');
    expect(workflowEnvText).not.toContain('OPENAI_MODEL');
  });
});
