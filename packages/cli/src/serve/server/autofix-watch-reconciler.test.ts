/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  scanReconciliationWatches,
  watchHealth,
  type AutofixPrWatchView,
} from '../routes/autofix-pr-watches.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import {
  createAutofixWatchReconciler,
  type AutofixWatchRecovery,
  type WatchObservation,
} from './autofix-watch-reconciler.js';

vi.mock('../routes/autofix-pr-watches.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/autofix-pr-watches.js')>()),
  scanReconciliationWatches: vi.fn(),
}));
vi.mock(
  '@qwen-code/qwen-code-core/services/cronTasksFile.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/cronTasksFile.js')
    >()),
    readCronTasks: vi.fn(),
  }),
);

const root = '/fixture';
const minute = 60_000;
const row: WatchObservation = {
  host: 'github.com',
  repo: 'o/r',
  pr: 7,
  workspaceId: 'ws',
  sessionId: 'owner',
  task: 'feedc0ffee12',
  authorized: true,
  ownerConfirmed: true,
  intent: 'active',
  prState: 'open',
  job: 'missing',
  round: 'idle',
};
const watch: AutofixPrWatchView = {
  host: row.host,
  repo: row.repo,
  pr: 7,
  session: 'owner',
  url: 'https://github.com/o/r/pull/7',
  headRefName: 'topic',
  headSha: 'a'.repeat(40),
  pushes: 0,
  maxPushes: 10,
  preparedAt: null,
  lastCheck: null,
  checkedRecently: false,
  lastRound: null,
  stopped: null,
  ended: null,
  worktreeExists: true,
  inPlace: false,
  fix: null,
  needsHuman: [],
  watch: { task: row.task, every: 2, reply: true, instructions: '' },
};
function setup(trusted = true) {
  const runtime = {
    workspaceId: 'ws',
    workspaceCwd: root,
    sessionRuntimeBaseDir: root,
    primary: true,
    trusted,
  } as WorkspaceRuntime;
  const registry = createWorkspaceRegistry([runtime], {
    scanUnindexedOwners: false,
  });
  const fleet = new AutofixConcurrencyGate({
    maxConcurrentRounds: 1,
    centralDriverEnabled: false,
  });
  const snapshot = vi
    .fn<AutofixWatchRecovery['snapshot']>()
    .mockResolvedValue([row]);
  const ensure = vi
    .fn<AutofixWatchRecovery['ensureRegistered']>()
    .mockResolvedValue('registered');
  const service = createAutofixWatchReconciler(registry, fleet, {
    snapshot,
    ensureRegistered: ensure,
  });
  return { service, registry, fleet, snapshot, ensure };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(scanReconciliationWatches).mockResolvedValue({
    v: 1,
    available: true,
    root,
    watches: [watch],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('separates first round, missing evidence, stale checks and terminal states', () => {
  const now = Date.now();
  const recent = new Date(now - minute).toISOString();
  const old = new Date(now - 4 * minute).toISOString();
  expect(watchHealth({ ...watch, preparedAt: recent }, 'unknown', now)).toBe(
    'initializing',
  );
  expect(watchHealth({ ...watch, preparedAt: old }, 'unknown', now)).toBe(
    'stalled',
  );
  expect(watchHealth({ ...watch, lastCheck: old }, 'present', now)).toBe(
    'stalled',
  );
  expect(watchHealth({ ...watch, lastCheck: recent }, 'present', now)).toBe(
    'watching',
  );
  expect(watchHealth({ ...watch, lastCheck: recent }, 'missing', now)).toBe(
    'degraded',
  );
  expect(watchHealth({ ...watch, lastCheck: 'invalid' }, 'present', now)).toBe(
    'degraded',
  );
  expect(watchHealth({ ...watch, lastCheck: old }, 'fixing', now)).toBe(
    'fixing',
  );
  expect(watchHealth({ ...watch, stopped: 'merged' }, 'paused', now)).toBe(
    'completed',
  );
  expect(
    watchHealth(
      {
        ...watch,
        needsHuman: [{ sha: watch.headSha, text: 'decision', at: old }],
      },
      'present',
      now,
    ),
  ).toBe('needs_human');
});

it('starts immediately, coalesces, rearms only on presence and stops polling', async () => {
  const { service, snapshot, ensure } = setup();
  service.start();
  service.start();
  await Promise.all([service.reconcile(), service.reconcile()]);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(ensure.mock.calls[0]![0]).toEqual(row);
  await vi.advanceTimersByTimeAsync(3 * minute);
  expect(ensure).toHaveBeenCalledTimes(1);
  snapshot.mockResolvedValueOnce([{ ...row, job: 'present' }]);
  await vi.advanceTimersByTimeAsync(2 * minute);
  expect(ensure).toHaveBeenCalledTimes(2);
  await service.stop();
  await vi.advanceTimersByTimeAsync(minute);
  expect(snapshot).toHaveBeenCalledTimes(6);
});

it('honors retry-after and bounds retries including thrown errors', async () => {
  const { service, ensure } = setup();
  ensure
    .mockResolvedValueOnce({ retryAfterMs: 5 * minute })
    .mockRejectedValue(new Error('unavailable'));
  service.start();
  await service.reconcile();
  await vi.advanceTimersByTimeAsync(5 * minute - 1);
  expect(ensure).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2 * minute);
  expect(ensure).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(30 * minute);
  expect(ensure).toHaveBeenCalledTimes(3);
  await service.stop();
});

it('never guesses authorization, generation, owner, missing job or open state', async () => {
  const { service, snapshot, ensure, fleet, registry } = setup();
  const patches: Array<Partial<WatchObservation>> = [
    { authorized: false },
    { ownerConfirmed: false },
    { sessionId: 'other' },
    { workspaceId: 'unknown' },
    { task: 'abcdef123456' },
    { intent: 'stopped' },
    { intent: 'paused' },
    { prState: 'unknown' },
    { prState: 'merged' },
    { prState: 'closed' },
    { job: 'unknown' },
    { job: 'present' },
    { round: 'initializing' },
    { round: 'fixing' },
    { round: 'unknown' },
  ];
  for (const patch of patches) {
    snapshot.mockResolvedValueOnce([{ ...row, ...patch }]);
    await service.reconcile();
  }
  snapshot.mockResolvedValueOnce([
    row,
    { ...row, repo: 'O/R', sessionId: 'other' },
  ]);
  await service.reconcile();
  fleet.pause();
  await service.reconcile();
  fleet.resume();
  vi.spyOn(registry, 'resolveLiveSessionOwner').mockReturnValue({
    kind: 'ambiguous',
    runtimes: [registry.primary],
  });
  await service.reconcile();
  expect(ensure).not.toHaveBeenCalled();
});

it('does not scan or restore untrusted and closed generations', async () => {
  const untrusted = setup(false);
  const closed = setup();
  closed.registry.primaryEntry.current!.guard.close();
  await untrusted.service.reconcile();
  await closed.service.reconcile();
  expect(scanReconciliationWatches).not.toHaveBeenCalled();
  expect(untrusted.ensure).not.toHaveBeenCalled();
  expect(closed.ensure).not.toHaveBeenCalled();
});

it('does not restore when disk contradicts the authorized snapshot', async () => {
  const { service, ensure } = setup();
  const patches: Array<Partial<AutofixPrWatchView>> = [
    { ended: { at: new Date().toISOString(), reason: 'stop' } },
    { stopped: 'closed' },
    { worktreeExists: false },
    { fix: { attempt: 'a', startedAt: null, fresh: true } },
    { watch: null },
    { host: 'other.example' },
  ];
  for (const patch of patches) {
    vi.mocked(scanReconciliationWatches).mockResolvedValueOnce({
      v: 1,
      root,
      available: true,
      watches: [{ ...watch, ...patch }],
    });
    await service.reconcile();
  }
  expect(ensure).not.toHaveBeenCalled();
  await service.reconcile();
  expect(ensure).toHaveBeenCalledTimes(1);
});

it('invalidates the registration fence during shutdown', async () => {
  const { service, ensure } = setup();
  const states: boolean[] = [];
  const ready = new Promise<void>((started) => {
    ensure.mockImplementation(async (_, current, signal) => {
      states.push(current());
      started();
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve()),
      );
      states.push(current());
      return 'refused';
    });
  });
  service.start();
  await ready;
  await service.stop();
  expect(states).toEqual([true, false]);
});

it('observes real legacy gate syntax, not the cron id, and forgets unreadable tasks', async () => {
  const { registry, fleet } = setup();
  const legacy = createAutofixWatchReconciler(registry, fleet);
  const job = {
    id: 'unrelated',
    sessionId: 'owner',
    recurring: true,
    cron: '*/2 * * * *',
    prompt: 'tick',
    createdAt: 1,
    lastFiredAt: null,
    gate: '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 7 --gate --repo o/r --host github.com --session owner --task feedc0ffee12',
  };
  vi.mocked(readCronTasks)
    .mockResolvedValueOnce([job])
    .mockResolvedValueOnce([{ ...job, enabled: false }])
    .mockRejectedValueOnce(new Error('bad file'));
  await legacy.reconcile();
  expect(legacy.evidence(watch, root)).toBe('present');
  expect(legacy.evidence(watch, '/other')).toBe('unknown');
  await legacy.reconcile();
  expect(legacy.evidence(watch, root)).toBe('unknown');
  await legacy.reconcile();
  expect(legacy.evidence(watch, root)).toBe('unknown');
});

it('keeps ambiguity when three or more active observations share the same PR', async () => {
  const { registry, fleet } = setup();
  const service = createAutofixWatchReconciler(registry, fleet, {
    snapshot: async () => [
      { ...row, sessionId: 's1' },
      { ...row, sessionId: 's2' },
      { ...row, sessionId: 'owner' },
    ],
    ensureRegistered: vi.fn(async () => 'refused' as const),
  });
  await service.reconcile();
  expect(service.evidence(watch, root)).toBe('unknown');
  await service.stop();
});

it('runs one follow-up sweep when notifyChange arrives during an in-flight reconcile', async () => {
  const { registry, fleet } = setup();
  let releaseFirst!: () => void;
  let calls = 0;
  const service = createAutofixWatchReconciler(registry, fleet, {
    snapshot: async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return [];
      }
      return [{ ...row, job: 'present' }];
    },
    ensureRegistered: vi.fn(async () => 'refused' as const),
  });
  const first = service.reconcile();
  await vi.waitFor(() => expect(calls).toBe(1));
  const second = service.notifyChange();
  releaseFirst();
  await second;
  expect(calls).toBe(2);
  expect(service.evidence(watch, root)).toBe('present');
  await first;
  await service.stop();
});

it('does not drop notifyChange arriving right as a sweep resolves before pending clears', async () => {
  const { registry, fleet } = setup();
  let calls = 0;
  let secondResolved = false;
  let releaseSecond!: () => void;
  const service = createAutofixWatchReconciler(registry, fleet, {
    snapshot: async () => {
      calls += 1;
      if (calls === 1) return [];
      await new Promise<void>((resolve) => {
        releaseSecond = () => {
          secondResolved = true;
          resolve();
        };
      });
      return [{ ...row, job: 'present' }];
    },
    ensureRegistered: vi.fn(async () => 'refused' as const),
  });
  const first = service.reconcile();
  // Fire notifyChange on the microtask right after sweep 1 finishes its await.
  let followUp!: Promise<void>;
  queueMicrotask(() => {
    followUp = service.notifyChange();
  });
  await vi.waitFor(() => expect(calls).toBe(2));
  expect(secondResolved).toBe(false);
  let followUpDone = false;
  void followUp.then(() => {
    followUpDone = true;
  });
  await Promise.resolve();
  expect(followUpDone).toBe(false);
  releaseSecond();
  await Promise.all([first, followUp]);
  expect(followUpDone).toBe(true);
  expect(service.evidence(watch, root)).toBe('present');
  await service.stop();
});
