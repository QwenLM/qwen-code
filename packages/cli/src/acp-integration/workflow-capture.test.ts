/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { serializeWorkflowSnapshot } from '@qwen-code/acp-bridge/workflowHistory';
import { captureWorkflow } from './workflow-capture.js';

const run = {
  runId: 'wf_abc',
  parentSessionId: 'owner',
  status: 'completed' as const,
  meta: null,
  script: 'return args;\n',
  args: { key: 'private' },
  recentLogs: ['result'],
  startTime: 1,
  phases: [],
  agentsDispatched: 0,
  agentsCompleted: 0,
  tokensSpent: 0,
  tokenBudgetTotal: null,
  perPhaseTokens: [],
};
let root: string;
let live: unknown;
const config = {
  isTrustedFolder: () => true,
  getTargetDir: () => root,
  getSessionId: () => 'owner',
  getWorkflowRunRegistry: () => ({ get: () => live }),
  storage: {
    getWorkflowRunSnapshotPath: () => join(root, 'snapshot.json'),
    getGeneratedWorkflowsDir: () => join(root, 'generated'),
  },
} as unknown as Config;
const pending: Array<typeof run> = [];
const preview = () =>
  captureWorkflow(config, run.runId, 'preview-run', undefined, () => pending);
const save = (capture: unknown) =>
  captureWorkflow(config, run.runId, 'save-run', capture, () => pending);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dw3-capture-'));
  live = undefined;
  pending.length = 0;
  vi.spyOn(Storage, 'getUserWorkflowsDir').mockReturnValue(join(root, 'user'));
  const scriptPath = join(root, 'current.js');
  await writeFile(scriptPath, 'return "changed";');
  await writeFile(
    join(root, 'snapshot.json'),
    JSON.stringify({ ...run, scriptPath }),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it('accepts the same UUID owner on preview and save after resume', async () => {
  const id = '550e8400-e29b-41d4-a716-446655440000';
  vi.spyOn(config, 'getSessionId').mockReturnValue(id);
  live = { ...run, parentSessionId: id.toUpperCase() };
  const digest = (await preview()).preview!.digest;
  await expect(save({ name: 'report', digest })).resolves.toEqual({
    changed: true,
  });
});

it('does not shadow a visible user workflow', async () => {
  await mkdir(join(root, 'user'));
  await writeFile(join(root, 'user/report.js'), 'return 2;');
  const digest = (await preview()).preview!.digest;
  await expect(save({ name: 'report', digest })).resolves.toEqual({
    changed: false,
    exists: true,
  });
  expect(await readdir(root)).not.toContain('.qwen');
});

it('uses pending session history only while not persisted or deleted', async () => {
  pending.push({ ...run, script: 'return 3;' });
  expect((await preview()).preview?.script).toBe(run.script);
  await rm(join(root, 'snapshot.json'));
  const result = await preview();
  expect(result.preview?.script).toBe('return 3;');
  pending.length = 0;
  await expect(
    save({ name: 'report', digest: result.preview!.digest }),
  ).resolves.toEqual({ changed: false });
});

it('projects availability without publishing the script or inputs', () => {
  expect(
    serializeWorkflowSnapshot({ ...run, parentSessionId: undefined }, 'owner'),
  ).not.toHaveProperty('captureAvailable');
  const task = serializeWorkflowSnapshot(run, 'owner');
  expect(task.captureAvailable).toBe(true);
  expect(task).not.toHaveProperty('script');
  expect(task).not.toHaveProperty('args');
  expect(
    serializeWorkflowSnapshot({ ...run, workflowName: 'saved' }, 'owner')
      .captureAvailable,
  ).toBeUndefined();
  expect(
    serializeWorkflowSnapshot({ ...run, parentSessionId: 'other' }, 'owner')
      .captureAvailable,
  ).toBeUndefined();
  expect(
    serializeWorkflowSnapshot({ ...run, parentSessionId: 'other' })
      .captureAvailable,
  ).toBeUndefined();
});

it('saves just the snapshot bytes, never current file, inputs or supplied script', async () => {
  const result = await preview();
  expect(result).toEqual({
    changed: false,
    preview: { script: run.script, digest: expect.any(String) },
  });
  const capture = {
    name: 'report',
    digest: result.preview!.digest,
    script: 'replacement',
  };
  await expect(save(undefined)).resolves.toEqual({ changed: false });
  await expect(save({ ...capture, name: '../escape' })).resolves.toEqual({
    changed: false,
  });
  expect(await readdir(root)).toEqual(['current.js', 'snapshot.json']);
  await expect(save(capture)).resolves.toEqual({ changed: true });
  live = { ...run, script: 'return 2;' };
  await expect(save(capture)).resolves.toEqual({ changed: false });
  const next = await preview();
  expect(next.preview?.script).toBe('return 2;');
  await expect(
    save({ ...capture, digest: next.preview!.digest }),
  ).resolves.toEqual({ changed: false, exists: true });
  expect(await readFile(join(root, '.qwen/workflows/report.js'), 'utf8')).toBe(
    run.script,
  );
});

it.each([
  { status: 'running' },
  { status: 'failed' },
  { status: 'cancelled' },
  { script: ' ' },
  { workflowName: 'named' },
  { parentSessionId: 'other' },
  { parentSessionId: undefined },
  { runId: 'wf_bad' },
])(
  'does not fall back to disk for an ineligible registry entry %j',
  async (patch) => {
    const digest = (await preview()).preview!.digest;
    live = { ...run, ...patch };
    await expect(preview()).resolves.toEqual({ changed: false });
    await expect(save({ name: 'report', digest })).resolves.toEqual({
      changed: false,
    });
  },
);
