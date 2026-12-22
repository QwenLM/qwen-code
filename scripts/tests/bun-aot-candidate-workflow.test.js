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

const workflow = parse(
  readFileSync(
    new URL('../../.github/workflows/bun-aot-candidate.yml', import.meta.url),
    'utf8',
  ),
);
const steps = workflow.jobs.candidate.steps;

it('only builds AOT candidates on a manual main dispatch with read-only permissions', () => {
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.jobs.candidate.if).toBe("github.ref == 'refs/heads/main'");
  expect(steps.at(-1).uses).toMatch(/^actions\/upload-artifact@/);
  expect(steps.at(-1).with.overwrite).toBe(true);
  expect(steps.at(-2).run).toContain('sha256sum -c SHA256SUMS');
  expect(steps.at(-2).run).toContain('installed-acp.mjs');
  expect(steps.at(-2).run).toContain('--single-process | tee replay.jsonl');
});

it('uploads only a candidate that reports the built version', () => {
  expect(steps.at(-2).run).toContain(
    '[ "$candidate_version" = "$expected_version" ]',
  );
});

it('passes accepted AOT packager options and extracts standaloneArchiveName', () => {
  const run = steps.at(-2).run;
  const expectedArchive = standaloneArchiveName('linux-x64', 'bun', true);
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
    'node scripts/create-standalone-package.js --runtime bun --bun-aot --target linux-arm64',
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
