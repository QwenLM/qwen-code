/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GitHubPrSchedulerOptions } from './github-pr-scheduler.js';
import { startGitHubPrService } from './github-pr-service.js';
import { PrTaskFailure } from './github-pr-store.js';
import type { WorkspaceEntry } from '../workspace-registry.js';

const run = vi.hoisted(() => vi.fn<GitHubPrSchedulerOptions['run']>());
vi.mock('./github-pr-executor.js', () => ({
  createGitHubPrExecutor: () => ({ run }),
}));
const repository = 'github.com/team/repo';
const headSha = 'a'.repeat(40);
const event = {
  repository,
  prNumber: 42,
  kind: 'pr_push',
  headSha,
  deliveryId: randomUUID(),
} as const;
const settings = {
  enabled: true,
  actions: { review: { enabled: true, modelServiceId: 'flash' } },
  repositories: { [repository]: 'ws' },
};
let root: string;
let service: Awaited<ReturnType<typeof startGitHubPrService>>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pr-service-'));
  run.mockReset();
});
afterEach(async () => {
  await service?.dispose();
  service = undefined;
  await rm(root, { recursive: true, force: true });
});
function fixture() {
  const generation = {
    generationId: 1,
    policyRevision: 'boot',
    guard: { closed: false },
    runtime: { trusted: true, bridge: {} },
  };
  const entry = { state: 'active', internal: false, current: generation };
  const read = vi.fn().mockResolvedValue({ state: 'open', headSha });
  return {
    entry,
    read,
    deps: {
      file: join(root, 'tasks.json'),
      secret: randomUUID(),
      read,
      settings,
      workspaceRegistry: {
        getEntryByWorkspaceId: () => entry as WorkspaceEntry,
      },
      prepareIsolation: vi.fn(),
      isEnabledFlash: () => true,
    },
  };
}
it('rejects unsupported actions, ambiguous names and missing isolation', async () => {
  const { deps } = fixture();
  await expect(
    startGitHubPrService({ ...deps, prepareIsolation: undefined }),
  ).rejects.toThrow('configuration');
  await expect(
    startGitHubPrService({
      ...deps,
      settings: {
        ...settings,
        actions: { ...settings.actions, 'verify-pr': { enabled: true } },
      },
    }),
  ).rejects.toThrow('configuration');
  await expect(
    startGitHubPrService({
      ...deps,
      settings: {
        ...settings,
        repositories: {
          ...settings.repositories,
          [repository.toUpperCase()]: 'other',
        },
      },
    }),
  ).rejects.toThrow('mapping');
  await expect(
    startGitHubPrService({
      ...deps,
      settings: {
        ...settings,
        repositories: { 'owner/repo': 'ws' },
      },
    }),
  ).rejects.toThrow('mapping');
  expect(run).not.toHaveBeenCalled();
});

it('checks the authoritative head again before running, and polls for missed pushes', async () => {
  const { deps, read } = fixture();
  const newer = 'b'.repeat(40);
  read
    .mockResolvedValueOnce({ state: 'open', headSha })
    .mockResolvedValue({ state: 'open', headSha: newer });
  run.mockRejectedValue(new PrTaskFailure('request_budget_exceeded'));
  service = await startGitHubPrService(deps);
  await service!.webhook(event);
  await vi.waitFor(() =>
    expect(service!.snapshot().tasks[0]?.state).toBe('superseded'),
  );
  expect(run).not.toHaveBeenCalled();
  await service!.poll({ host: 'github.com', repo: 'team/repo', number: 42 });
  await vi.waitFor(() =>
    expect(service!.snapshot().tasks[1]).toMatchObject({
      state: 'failed',
      failureCode: 'request_budget_exceeded',
      payload: { headSha: newer, workspaceId: 'ws', action: 'review' },
      modelServiceId: 'flash',
    }),
  );
  expect(run).toHaveBeenCalledOnce();
});

it.each([
  [false, 'b'.repeat(40)],
  [true, 'b'.repeat(40)],
  [true, headSha],
] as const)(
  'admits a fresh push after a missed reopen but not a replay (restart: %s, head: %s)',
  async (restart, nextHead) => {
    const { deps, read } = fixture();
    service = await startGitHubPrService(deps);
    await service!.webhook(event);
    await vi.waitFor(() =>
      expect(service!.snapshot().tasks[0]?.state).toBe('succeeded'),
    );
    read.mockResolvedValue({ state: 'closed', headSha });
    await service!.webhook({
      ...event,
      kind: 'pr_closed',
      deliveryId: randomUUID(),
    });
    if (restart) {
      await service!.dispose();
      service = await startGitHubPrService(deps);
    }
    read.mockResolvedValue({ state: 'open', headSha });
    await service!.webhook(event);
    expect(service!.snapshot().closed).toHaveLength(1);
    const next = {
      ...event,
      headSha: nextHead,
      deliveryId: randomUUID(),
    };
    read.mockResolvedValue({ state: 'open', headSha: next.headSha });
    await service!.webhook(next);
    expect(service!.snapshot().closed).toEqual([]);
    expect(service!.snapshot().tasks[1]?.payload).toMatchObject({
      headSha: next.headSha,
      deliveryId: next.deliveryId,
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  },
);

it('persists a merge even after a close at the same head', async () => {
  const { deps, read } = fixture();
  service = await startGitHubPrService(deps);
  for (const state of ['closed', 'merged']) {
    read.mockResolvedValue({ state, headSha });
    await service!.webhook({
      ...event,
      kind: 'pr_closed',
      deliveryId: randomUUID(),
    });
  }
  await service!.dispose();
  service = await startGitHubPrService(deps);
  read.mockResolvedValue({ state: 'open', headSha });
  await service!.webhook(event);
  expect(service!.snapshot().closed[0]?.reason).toBe('merged');
  expect(service!.snapshot().tasks).toEqual([]);
});

it('recovers a running review after restart instead of blocking its prior session', async () => {
  const { deps } = fixture();
  let calls = 0;
  run.mockImplementation(async (_, signal, onSession) => {
    calls += 1;
    if (calls === 1) {
      await onSession('prior');
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  });
  service = await startGitHubPrService(deps);
  await service!.webhook(event);
  await vi.waitFor(() =>
    expect(service!.snapshot().tasks[0]).toMatchObject({
      state: 'running',
      sessionId: 'prior',
    }),
  );
  await service!.dispose();
  expect(run).toHaveBeenCalledOnce();
  service = await startGitHubPrService(deps);
  await vi.waitFor(() =>
    expect(service!.snapshot().tasks[0]?.state).toBe('succeeded'),
  );
  expect(run).toHaveBeenCalledTimes(2);
});

it('fences trust, generation and task ownership and drains the exiting worker', async () => {
  const { deps, entry, read } = fixture();
  const id = randomUUID();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  run.mockImplementation(async (_, signal, onSession) => {
    await onSession(id);
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    await gate;
  });
  service = await startGitHubPrService(deps);
  try {
    await service!.webhook(event);
    await vi.waitFor(() => expect(service!.ownsSession(id)).toBe(true));
    const current = entry.current;
    current.runtime.trusted = false;
    expect(service!.ownsSession(id)).toBe(false);
    current.runtime.trusted = true;
    entry.state = 'draining';
    expect(service!.ownsSession(id)).toBe(false);
    entry.state = 'active';
    expect(service!.ownsSession(id)).toBe(true);
    entry.current = { ...current, policyRevision: 'advanced' };
    expect(service!.ownsSession(id)).toBe(true);
    for (const change of [
      { generationId: 2 },
      { guard: { closed: false } },
      { runtime: { ...current.runtime } },
    ]) {
      entry.current = { ...current, ...change };
      expect(service!.ownsSession(id)).toBe(false);
    }
    entry.current = current;
    const bridge = current.runtime.bridge;
    current.runtime.bridge = {};
    expect(service!.ownsSession(id)).toBe(false);
    current.runtime.bridge = bridge;
    expect(service!.ownsSession(id)).toBe(true);
    read.mockResolvedValue({ state: 'open', headSha: 'b'.repeat(40) });
    await service!.poll({ host: 'github.com', repo: 'team/repo', number: 42 });
    expect(service!.ownsSession(id)).toBe(false);
    const drained = vi.fn();
    const stopping = service!.dispose().then(drained);
    expect(run.mock.calls[0]![1].aborted).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).not.toHaveBeenCalled();
    release();
    await stopping;
    expect(drained).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});
