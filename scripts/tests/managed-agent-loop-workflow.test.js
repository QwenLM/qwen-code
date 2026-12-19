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
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = parse(
  readFileSync('.github/workflows/managed-agent-loop.yml', 'utf8'),
);
const job = workflow.jobs['managed-loop'];
const modes = job.steps.filter((step) => step.env?.MANAGED_LOOP_MODE);

describe('Managed loop CI coverage', () => {
  it('runs both loop modes on PRs, main and nightly without depending on Java tier selection', () => {
    expect(workflow.on.pull_request.branches).toContain('main');
    expect(workflow.on.push.branches).toContain('main');
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on).not.toHaveProperty('pull_request_target');
    expect(job).not.toHaveProperty('needs');
    expect(job).not.toHaveProperty('strategy');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    // Exact set, not arrayContaining: the negatives below (`!packages/cli/src/ui/**`
    // and the generic test/snapshot excludes) narrow this lane away from TUI-only
    // and test-only changes; a floor still passes when a later PR drops one.
    expect([...workflow.on.pull_request.paths].sort()).toEqual(
      [
        '!**/*.md',
        '!packages/**/*.spec.*',
        '!packages/**/*.test.*',
        '!packages/**/__snapshots__/**',
        '!packages/**/__tests__/**',
        '!packages/cli/src/ui/**',
        '!packages/serve/src/support/ui/voice/**',
        '!packages/serve/src/support/utils/escape-ansi-ctrl-codes.ts',
        '!packages/serve/src/support/utils/terminal-text.ts',
        '!packages/serve/src/support/ui/utils/history-gap-notice.ts',
        '!packages/serve/src/support/ui/utils/export/**',
        '.github/actions/**',
        '.github/workflows/managed-agent-loop.yml',
        'integration-tests/cli/_daemon-harness.ts',
        'integration-tests/fake-openai-server.ts',
        'integration-tests/helpers/daemon-process.ts',
        'integration-tests/helpers/hosted-*',
        'integration-tests/managed-loop/**',
        'integration-tests/vitest.config.ts',
        'integration-tests/vitest.managed-loop.config.ts',
        'package.json',
        'packages/acp-bridge/**',
        'packages/cli/**',
        'packages/core/**',
        'packages/sdk-typescript/**',
        'packages/serve/**',
        'packages/settings/**',
        'pnpm-lock.yaml',
        'scripts/tests/managed-agent-loop-workflow.test.js',
      ].sort(),
    );
  });

  it('builds once and still checks kernel after a shared failure', () => {
    const builds = job.steps.filter((step) =>
      step.run?.includes('npm run build'),
    );
    expect(builds).toHaveLength(1);
    expect(builds[0]).toMatchObject({
      id: 'build',
      run: 'npm run build && npm run bundle',
    });
    expect(job.steps.indexOf(builds[0])).toBeLessThan(
      job.steps.indexOf(modes[0]),
    );
    expect(modes.map((step) => step.env.MANAGED_LOOP_MODE)).toEqual([
      'shared',
      'kernel',
    ]);
    expect(modes[0].if).toBeUndefined();
    expect(modes[1].if).toBe(
      "${{ !cancelled() && steps.build.outcome == 'success' }}",
    );
    for (const step of modes) {
      expect(step['continue-on-error']).toBeUndefined();
    }
  });

  it('runs the same dedicated no-retry suite in both modes', () => {
    const config = readFileSync(
      'integration-tests/vitest.managed-loop.config.ts',
      'utf8',
    );
    // Recursive, to match the recursive `**/managed-loop/**` exclusion in
    // the ordinary config: a non-recursive include leaves a nested test
    // collected by neither lane.
    expect(config).toContain("include: ['managed-loop/**/*.test.ts']");
    expect(config).toContain('retry: 0');
    expect(
      readFileSync('integration-tests/vitest.config.ts', 'utf8'),
    ).toContain("'**/managed-loop/**'");
    const [shared, kernel] = modes;
    expect(kernel.run).toBe(shared.run);
    expect(shared.run).toContain('--config vitest.managed-loop.config.ts');
    expect(shared.run).not.toContain('passWithNoTests');
    expect(shared.run).toContain(
      '$MANAGED_LOOP_REPORT_DIR/$MANAGED_LOOP_MODE/tests.json',
    );
    expect(shared.run).toContain('report.numPassedTests, 2');
    expect(shared.run).toContain('report.numPendingTests, 0');
    expect(shared.run).toContain("['hosted-agent-core', 'daemon-acp']");
  });

  it('uploads separate evidence for each mode even on failure', () => {
    const uploads = job.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(uploads).toHaveLength(2);
    for (const [mode, other] of [
      ['shared', 'kernel'],
      ['kernel', 'shared'],
    ]) {
      const upload = uploads.find(
        (step) =>
          step.with.name === `managed-loop-${mode}-\${{ github.run_attempt }}`,
      );
      expect(upload.if).toBe('${{ always() }}');
      expect(upload.with.path).toBe(
        `test-results/managed-loop/\n!test-results/managed-loop/${other}/**`,
      );
    }
  });

  it('preflights the fleet host before installing on it', () => {
    // This lane joined the persistent fleet with the trusted-PR routing split,
    // and every other heavy ecs-qwen lane fails fast on a saturated host before
    // it installs and builds. Without the gate a trusted PR that lands on a
    // host at its disk or inode floor reaches `Install dependencies` and dies
    // mid-build, which reads as a loop regression on the lane whose job is
    // telling that apart from a host fault.
    const gate = job.steps.find(
      (step) => step.name === 'Disk floor gate (self-hosted)',
    );
    expect(gate.if).toBe("${{ runner.environment == 'self-hosted' }}");
    expect(gate.env).toEqual({
      DISK_FLOOR_MIN_FREE_KB: '8388608',
      DISK_FLOOR_MAX_USED_PCT: '85',
    });
    // The invocation and its position are what make the gate act: a gutted
    // `run:` that keeps the name and both overrides, or a gate below the
    // install it protects, must red here.
    expect(gate.run).toBe(
      'bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"',
    );
    const names = job.steps.map((step) => step.name);
    expect(names.indexOf('Disk floor gate (self-hosted)')).toBeGreaterThan(
      names.indexOf('Recreate runner Git metadata'),
    );
    expect(names.indexOf('Disk floor gate (self-hosted)')).toBeLessThan(
      names.indexOf('Install dependencies'),
    );
  });

  it('rejects skipped paths and missing or cross-mode evidence', () => {
    const script = modes[0].run.split("<<'NODE'\n")[1].replace(/\nNODE$/, '');
    const root = mkdtempSync(path.join(tmpdir(), 'managed-loop-gate-'));
    const dir = path.join(root, 'shared');
    mkdirSync(dir);
    const report = {
      numTotalTests: 2,
      numPassedTests: 2,
      numPendingTests: 0,
      success: true,
    };
    const save = () =>
      writeFileSync(path.join(dir, 'tests.json'), JSON.stringify(report));
    const run = () =>
      spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          MANAGED_LOOP_MODE: 'shared',
          MANAGED_LOOP_REPORT_DIR: root,
        },
        encoding: 'utf8',
      }).status;
    try {
      save();
      for (const surface of ['hosted-agent-core', 'daemon-acp']) {
        writeFileSync(
          path.join(dir, `${surface}.json`),
          JSON.stringify({
            mode: 'shared',
            surface,
            evidence: { status: 'pass' },
          }),
        );
      }
      expect(run()).toBe(0);
      report.numPendingTests = 1;
      save();
      expect(run()).not.toBe(0);
      report.numPendingTests = 0;
      save();
      rmSync(path.join(dir, 'daemon-acp.json'));
      expect(run()).not.toBe(0);
      writeFileSync(
        path.join(dir, 'daemon-acp.json'),
        JSON.stringify({
          mode: 'kernel',
          surface: 'daemon-acp',
          evidence: { status: 'pass' },
        }),
      );
      expect(run()).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
