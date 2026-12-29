/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { standaloneArchiveName } from '../create-standalone-package.js';

const workflowText = readFileSync(
  new URL('../../.github/workflows/bun-aot-candidate.yml', import.meta.url),
  'utf8',
);
const workflow = parse(workflowText);
const steps = workflow.jobs.candidate.steps;
const packageStep = steps.find(
  (step) => step.name === 'Package and exercise a clean installation',
);
const uploadStep = steps.at(-1);

it('runs only on main schedule or manual dispatch with concurrency and read-only permissions', () => {
  expect(Object.keys(workflow.on).sort()).toEqual([
    'schedule',
    'workflow_dispatch',
  ]);
  expect(workflow.on.schedule).toHaveLength(1);
  expect(workflow.on.schedule[0].cron).toMatch(/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.concurrency).toEqual({
    group: 'bun-aot-candidate-${{ github.ref }}',
    'cancel-in-progress': false,
  });
  expect(workflow.jobs.candidate.if).toBe(
    "github.ref == 'refs/heads/main' && (github.event_name != 'schedule' || github.repository == 'QwenLM/qwen-code')",
  );
  expect(workflowText).not.toContain('gh release');
  expect(workflowText).not.toContain('npm publish');
  expect(uploadStep.uses).toMatch(/^actions\/upload-artifact@/);
  expect(uploadStep.with.overwrite).toBe(true);
  expect(packageStep.run).toContain('sha256sum -c SHA256SUMS');
  expect(packageStep.run).toContain('installed-acp.mjs');
  expect(packageStep.run).toContain('--single-process | tee replay.jsonl');
});

it('uploads only a candidate that reports the built version', () => {
  expect(packageStep.run).toContain(
    '[ "$candidate_version" = "$expected_version" ]',
  );
});

it.each(['candidate', 'candidate_arm64'])(
  '%s verifies installed Landlock and Bubblewrap sandboxes before upload',
  (job) => {
    const steps = workflow.jobs[job].steps;
    const packageStepIndex = steps.findIndex((step) =>
      step.run?.includes('installed-acp.mjs'),
    );
    const sandboxStepIndex = steps.findIndex(
      (step) =>
        step.name === 'Verify installed Linux sandbox (Landlock + Bubblewrap)',
    );
    const sandboxStep = steps[sandboxStepIndex];
    expect(packageStepIndex).toBeGreaterThan(-1);
    expect(sandboxStepIndex).toBeGreaterThan(packageStepIndex);
    expect(sandboxStepIndex).toBeLessThan(
      steps.findIndex((step) =>
        step.uses?.startsWith('actions/upload-artifact@'),
      ),
    );
    expect(sandboxStep['continue-on-error']).toBeUndefined();
    expect(sandboxStep.run).toBe(
      'bash .github/scripts/verify-bun-aot-sandbox.sh "$RUNNER_TEMP/clean prefix/qwen-code/bin/qwen"',
    );
  },
);

it('requires both installed sandbox backends to verify and execute', () => {
  const script = readFileSync(
    new URL('../../.github/scripts/verify-bun-aot-sandbox.sh', import.meta.url),
    'utf8',
  );
  expect(script).toContain('bubblewrap');
  expect(script).toContain('kernel.apparmor_restrict_unprivileged_userns=0');
  expect(script).toContain('"$cli" sandbox --verify');
  expect(script).toContain('"$cli" sandbox -- /bin/sh -c');
  expect(script).toContain('backend: ${backend} → ${backend}');
  expect(script).toContain('Confinement verified (4 checks).');
  expect(script).toContain(
    `if grep -q '^FAIL ' <<< "$verify_out"; then exit 1; fi`,
  );
  expect(script).toContain('run_sandbox_smoke landlock open');
  expect(script).toContain('run_sandbox_smoke bwrap closed');
});

it('passes accepted AOT packager options and extracts standaloneArchiveName', () => {
  const run = packageStep.run;
  const expectedArchive = standaloneArchiveName('linux-x64', 'bun', true);
  expect(run).toContain(
    'node scripts/create-standalone-package.js --runtime bun --bun-aot --aot-pgo --target linux-x64',
  );
  expect(run).toContain(`tar xzf ${expectedArchive} `);

  const packager = fileURLToPath(
    new URL('../create-standalone-package.js', import.meta.url),
  );
  const probe = spawnSync(
    process.execPath,
    [
      packager,
      '--runtime',
      'bun',
      '--bun-aot',
      '--aot-pgo',
      '--target',
      'linux-x64',
      '--node-archive',
      '/tmp/does-not-exist-bun.tgz',
      '--out-dir',
      '/tmp/qwen-probe-out',
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  expect(probe.status).not.toBe(0);
  expect(probe.stderr).not.toContain('Unknown option:');
});

it('builds and qualifies a native linux-arm64 candidate on ubuntu-24.04-arm', () => {
  const arm64Job = workflow.jobs.candidate_arm64;
  expect(arm64Job).toBeDefined();
  expect(arm64Job['runs-on']).toBe('ubuntu-24.04-arm');
  expect(arm64Job.if).toBe(
    "github.ref == 'refs/heads/main' && (github.event_name != 'schedule' || github.repository == 'QwenLM/qwen-code')",
  );

  const arm64Steps = arm64Job.steps;
  const pkgStep = arm64Steps.find(
    (step) => step.name === 'Package and exercise a clean installation',
  );
  expect(pkgStep).toBeDefined();
  const expectedArchive = standaloneArchiveName('linux-arm64', 'bun', true);
  expect(pkgStep.run).toContain('@oven/bun-linux-aarch64@1.5.0');
  expect(pkgStep.run).toContain(
    'node scripts/create-standalone-package.js --runtime bun --bun-aot --aot-pgo --target linux-arm64',
  );
  expect(pkgStep.run).toContain('sha256sum -c SHA256SUMS');
  expect(pkgStep.run).toContain(`tar xzf ${expectedArchive} `);
  expect(pkgStep.run).toContain(
    '[ "$candidate_version" = "$expected_version" ]',
  );
  expect(pkgStep.run).toContain('installed-acp.mjs');
  expect(pkgStep.run).toContain('--single-process | tee replay.jsonl');

  const uploadStep = arm64Steps.at(-1);
  expect(uploadStep.uses).toMatch(/^actions\/upload-artifact@/);
  expect(uploadStep.with.name).toBe('qwen-code-linux-arm64-bun-aot-candidate');
  expect(uploadStep.with.overwrite).toBe(true);

  const packager = fileURLToPath(
    new URL('../create-standalone-package.js', import.meta.url),
  );
  const probe = spawnSync(
    process.execPath,
    [
      packager,
      '--runtime',
      'bun',
      '--bun-aot',
      '--aot-pgo',
      '--target',
      'linux-arm64',
      '--node-archive',
      '/tmp/does-not-exist-bun.tgz',
      '--out-dir',
      '/tmp/qwen-probe-out',
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  expect(probe.status).not.toBe(0);
  expect(probe.stderr).not.toContain('Unknown option:');
});
