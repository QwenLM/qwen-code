/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = parse(
  readFileSync('.github/workflows/managed-agent-loop.yml', 'utf8'),
);
const job = workflow.jobs['managed-loop'];
const verify = job.steps.find(
  (step) => step.name === 'Verify both Managed paths',
);

describe('Managed loop CI coverage', () => {
  it('runs on PRs, main and nightly without depending on Java tier selection', () => {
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
        'packages/acp-protocol/**',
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

  it('builds once, then verifies', () => {
    const builds = job.steps.filter((step) =>
      step.run?.includes('npm run build'),
    );
    expect(builds).toHaveLength(1);
    expect(builds[0].run).toBe('npm run build && npm run bundle');
    expect(job.steps.indexOf(builds[0])).toBeLessThan(
      job.steps.indexOf(verify),
    );
    expect(verify.if).toBeUndefined();
    expect(verify['continue-on-error']).toBeUndefined();
  });

  it('runs the dedicated no-retry suite', () => {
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
    expect(verify.run).toContain('--config vitest.managed-loop.config.ts');
    expect(verify.run).not.toContain('passWithNoTests');
    expect(verify.run).toContain('$MANAGED_LOOP_REPORT_DIR/tests.json');
    expect(verify.run).toContain('report.numPassedTests, 2');
    expect(verify.run).toContain('report.numPendingTests, 0');
    expect(verify.run).toContain("['hosted-agent-core', 'daemon-acp']");
  });

  it('uploads the evidence even on failure', () => {
    const uploads = job.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(uploads).toHaveLength(1);
    expect(uploads[0].if).toBe('${{ always() }}');
    expect(uploads[0].with).toMatchObject({
      name: 'managed-loop-${{ github.run_attempt }}',
      path: 'test-results/managed-loop/',
    });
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

  it('rejects skipped paths and missing or mislabelled evidence', () => {
    const script = verify.run.split("<<'NODE'\n")[1].replace(/\nNODE$/, '');
    const dir = mkdtempSync(path.join(tmpdir(), 'managed-loop-gate-'));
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
        env: { ...process.env, MANAGED_LOOP_REPORT_DIR: dir },
        encoding: 'utf8',
      }).status;
    try {
      save();
      for (const surface of ['hosted-agent-core', 'daemon-acp']) {
        writeFileSync(
          path.join(dir, `${surface}.json`),
          JSON.stringify({ surface, evidence: { status: 'pass' } }),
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
          surface: 'hosted-agent-core',
          evidence: { status: 'pass' },
        }),
      );
      expect(run()).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
