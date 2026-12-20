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
