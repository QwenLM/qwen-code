/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const exitCode = process.exitCode;
const argv = process.argv;
const root = resolve('packages/core');
const moduleId = resolve(
  root,
  'src/managed-runtime/http-managed-session-store.settlement-recovery.test.ts',
);
const close = vi.fn();
let sequencer;

beforeEach(async () => {
  vi.stubEnv('UNIT_TEST_SHARD', '2/3');
  vi.stubEnv('GITHUB_JOB', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  process.exitCode = 0;
  process.argv = ['node', 'vitest', 'run', '--shard=2/3', '--passWithNoTests'];
  const { linuxUnitSequence } = await import('../ci/linux-unit-sequencer.ts');
  sequencer = new linuxUnitSequence.sequencer({
    config: { root, shard: { index: 2, count: 3 } },
    onClose: close,
  });
});

afterEach(() => {
  process.exitCode = exitCode;
  process.argv = argv;
  close.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('distinguishes missing discovery, a non-owner and a file filter', async () => {
  const other = { moduleId: resolve(root, 'src/other.test.ts') };
  await expect(sequencer.shard([other])).rejects.toThrow(
    'Missing tenant contract',
  );
  await sequencer.sort(await sequencer.shard([{ moduleId }]));
  process.argv.push('src/other.test.ts');
  await sequencer.sort(await sequencer.shard([other]));
  expect(close).not.toHaveBeenCalled();
});

it.each([
  'passed',
  'missing',
  'failed',
  'skipped',
  'pending',
  'duplicate',
  'no report',
])('checks the final result of a preselected cold case: %s', async (state) => {
  const spec = { moduleId };
  await sequencer.sort([spec]);
  const tests = ['matching', 'tenantId', 'workspaceId', 'sessionId'].map(
    (field) => ({
      fullName: `HTTP Managed Session store settlement recovery regressions (#14674) > cold load ownership > checks the cold genesis key before replay: ${field}`,
      result: () => ({
        state:
          field === 'sessionId' && state !== 'duplicate' ? state : 'passed',
      }),
    }),
  );
  if (state === 'missing') tests.pop();
  if (state === 'duplicate') tests.push(tests[3]);
  if (state !== 'no report') {
    spec.testModule = {
      moduleId,
      state: () => 'passed',
      children: { allTests: () => tests },
    };
  }
  close.mock.calls[0][0]();
  expect(process.exitCode).toBe(state === 'passed' ? 0 : 1);
});

it('requires the resident report only on the assigned shard', async () => {
  const serve = resolve('packages/serve');
  const spec = {
    moduleId: resolve(
      serve,
      'src/hosted-harness-session.resident-scope.test.ts',
    ),
  };
  const { linuxUnitSequence } = await import('../ci/linux-unit-sequencer.ts');
  for (const index of [1, 2, 3]) {
    const lane = new linuxUnitSequence.sequencer({
      config: { root: serve, shard: { index, count: 3 } },
      onClose: close,
    });
    await lane.sort(await lane.shard([spec]));
  }
  expect(close).toHaveBeenCalledTimes(1);
  close.mock.calls[0][0]();
  expect(process.exitCode).toBe(1);
});
