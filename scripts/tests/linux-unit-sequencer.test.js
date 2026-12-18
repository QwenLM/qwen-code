/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../ci/linux-unit-weights.json', () => ({
  default: {
    'cli/a.test.ts': 100,
    'cli/b.test.ts': 90,
    'cli/c.test.ts': 80,
    'cli/d.test.ts': 70,
    'web-shell/client/App.test.tsx': 62,
    'web-shell/client/AppRetryAndScheduling.test.tsx': 59,
    'web-shell/client/AppTasksAndWorkflows.test.tsx': 53,
    'web-shell/client/AppNavigationAndSkills.test.tsx': 51,
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('keeps the default sequencer outside the Linux unit lane', async () => {
  vi.stubEnv('UNIT_TEST_SHARD', undefined);
  const { default: cli } = await import('../../packages/cli/vitest.config.js');
  const { default: webShell } = await import(
    '../../packages/web-shell/vitest.config.js'
  );
  expect(cli.test.sequence.sequencer).toBeUndefined();
  expect(webShell.test.sequence.sequencer).toBeUndefined();
});

it('balances slow pairs and covers new files exactly once across runners', async () => {
  vi.stubEnv('UNIT_TEST_SHARD', '1/2');
  const { default: cli } = await import('../../packages/cli/vitest.config.js');
  const { default: core } = await import(
    '../../packages/core/vitest.config.js'
  );
  const { default: webShell } = await import(
    '../../packages/web-shell/vitest.config.js'
  );
  const Sequencer = cli.test.sequence.sequencer;
  expect(core.test.sequence.sequencer).toBe(Sequencer);
  expect(webShell.test.sequence.sequencer).toBe(Sequencer);

  const files = ['a', 'b', 'c', 'd', 'new'];
  const shard = async (index, names) => {
    const root = resolve('runner-' + index, 'packages', 'cli');
    const config = { root, shard: { index, count: 2 } };
    const specs = names.map((name) => ({
      moduleId: join(root, name + '.test.ts'),
      name,
    }));
    const selected = await new Sequencer({ config }).shard(specs);
    return selected.map((file) => file.name);
  };
  const first = await shard(1, files);
  const second = await shard(2, [...files].reverse());
  expect([...first, ...second].sort()).toEqual(files);
  expect(first).toEqual(['a', 'd', 'new']);
  expect(second).toEqual(['b', 'c']);
});

it('resolves weights relative to packages/ when a workspace sets a nested root', async () => {
  vi.stubEnv('UNIT_TEST_SHARD', '1/2');
  const { default: webShell } = await import(
    '../../packages/web-shell/vitest.config.js'
  );
  const Sequencer = webShell.test.sequence.sequencer;

  const files = [
    'App',
    'AppNavigationAndSkills',
    'AppRetryAndScheduling',
    'AppTasksAndWorkflows',
    'NewPanel',
  ];
  const shard = async (index, names) => {
    const root = resolve('runner-' + index, 'packages', 'web-shell', 'client');
    const config = { root, shard: { index, count: 2 } };
    const specs = names.map((name) => ({
      moduleId: join(root, name + '.test.tsx'),
      name,
    }));
    const selected = await new Sequencer({ config }).shard(specs);
    return selected.map((file) => file.name);
  };
  const first = await shard(1, files);
  const second = await shard(2, [...files].reverse());
  expect([...first, ...second].sort()).toEqual(files);
  expect(first).toEqual(['App', 'AppNavigationAndSkills']);
  expect(second).toEqual([
    'AppRetryAndScheduling',
    'AppTasksAndWorkflows',
    'NewPanel',
  ]);
});
