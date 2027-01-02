/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeGitHubPrTask, type GitHubPrTaskAction } from './events.js';
import {
  GitHubPrScheduler,
  MAX_RECHECK_ATTEMPTS,
  type GitHubPrSchedulerOptions,
} from './github-pr-scheduler.js';
import {
  PrTaskFailure,
  loadGitHubPrLedger,
  MAX_CLOSED,
  MAX_TASKS,
  saveGitHubPrLedger,
} from './github-pr-store.js';

const repo = 'github.com/org/repo';
function push(
  headSha: string,
  action: GitHubPrTaskAction = 'review',
  repository = repo,
  deliveryId = headSha,
) {
  return normalizeGitHubPrTask({
    kind: 'pr_push',
    repository,
    prNumber: 7,
    headSha,
    action,
    deliveryId,
    workspaceId: 'ws',
  });
}

function deferred<T = void>() {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done as (value?: T | PromiseLike<T>) => void;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('GitHubPrScheduler', () => {
  let dir: string;
  let file: string;
  let scheduler: GitHubPrScheduler;
  const runs: Array<{
    args: Parameters<GitHubPrSchedulerOptions['run']>;
    finish: () => void;
  }> = [];
  const count = (n: number) =>
    vi.waitFor(() => expect(runs).toHaveLength(n), { interval: 5 });
  async function start(
    maxConcurrentTasks = 2,
    recheck: GitHubPrSchedulerOptions['recheck'] = async () => 'current',
  ) {
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks,
      recheck,
      run(...args) {
        const gate = deferred();
        runs.push({ args, finish: gate.resolve });
        return gate.promise;
      },
    });
  }

  async function interruptFirstHead(withSession = true) {
    await start(1);
    await scheduler.enqueue(push('a'), 'flash', true);
    await count(1);
    if (withSession) await runs[0]!.args[2]('prior');
    await scheduler.dispose();
    return runs[0]!.args;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'github-pr-'));
    file = join(dir, 'state.json');
    runs.length = 0;
  });
  afterEach(async () => {
    await scheduler?.dispose().catch(() => undefined);
    for (const run of runs) run.finish();
    await rm(dir, { recursive: true, force: true });
  });

  it('persists only typed failure codes and never exception text', async () => {
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      recheck: async () => 'current',
      run: async ({ payload }) => {
        if (payload.headSha === 'a')
          throw new PrTaskFailure('invalid_report', 'private detail');
        if (payload.headSha === 'b')
          throw Object.assign(new PrTaskFailure('invalid_report'), {
            code: 'private detail',
          });
        throw new Error('private detail');
      },
    });
    for (const head of ['a', 'b', 'c']) {
      await scheduler.enqueue(push(head), 'flash');
      await vi.waitFor(async () =>
        expect(
          (await loadGitHubPrLedger(file)).tasks.find(
            (t) => t.payload.headSha === head,
          )?.state,
        ).toBe('failed'),
      );
    }
    const ledger = await loadGitHubPrLedger(file);
    expect(ledger.tasks.map((t) => t.failureCode)).toEqual([
      'invalid_report',
      undefined,
      undefined,
    ]);
    expect(await readFile(file, 'utf8')).not.toContain('private detail');
  });

  it.skipIf(process.platform === 'win32')(
    'keeps ledger replacements private',
    async () => {
      const parent = join(dir, 'private');
      file = join(parent, 'state.json');
      await start();
      await scheduler.close(repo, 7);
      await scheduler.reopen(repo, 7);
      expect((await stat(parent)).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    },
  );

  it('requires a fresh authoritative check after reopening', async () => {
    await start(1, async () => 'closed');
    await scheduler.close(repo, 7);
    await scheduler.reopen(repo, 7);
    expect(scheduler.snapshot().closed).toHaveLength(0);
    await scheduler.enqueue(push('a'), 'flash');
    await vi.waitFor(() => expect(scheduler.snapshot().closed).toHaveLength(1));
    expect(scheduler.snapshot().tasks[0]?.state).toBe('canceled');
    expect(runs).toHaveLength(0);
  });

  it('coalesces B/C without aborting A and persists both delivery and head dedupe', async () => {
    await start();
    await scheduler.enqueue(push('a'), 'flash');
    await count(1);
    const [a, signal, session] = runs[0]!.args;
    expect(scheduler.isCurrent(a.taskId)).toBe(true);
    await session('initial');
    await Promise.all(
      ['b', 'c', 'b', 'a'].map((head, i) =>
        scheduler.enqueue(push(head, 'review', repo, `event-${i}`), 'flash2'),
      ),
    );
    expect(signal.aborted).toBe(false);
    expect(scheduler.isCurrent(a.taskId)).toBe(false);
    await expect(session('late')).rejects.toThrow('Task no longer current');
    expect(runs).toHaveLength(1);
    expect(scheduler.snapshot().tasks.map((t) => t.state)).toEqual([
      'running',
      'superseded',
      'queued',
    ]);
    runs[0]!.finish();
    await count(2);
    expect(runs[1]!.args[0]).toMatchObject({
      payload: { headSha: 'c' },
      modelServiceId: 'flash2',
    });
    runs[1]!.finish();
    await vi.waitFor(() =>
      expect(scheduler.snapshot().tasks[2]?.state).toBe('succeeded'),
    );
    await scheduler.dispose();
    await start();
    await scheduler.enqueue(push('d', 'review', repo, 'event-2'), 'flash');
    await scheduler.enqueue(push('c'), 'flash');
    expect(scheduler.snapshot().tasks.map((t) => t.state)).toEqual([
      'superseded',
      'superseded',
      'succeeded',
    ]);
    expect(scheduler.snapshot().tasks[0]?.sessionId).toBe('initial');
  });

  it.each(['closed', 'merged'] as const)(
    'fans out %s synchronously but counts exiting workers across repositories',
    async (reason) => {
      await start();
      for (const action of ['review', 'verify-pr'] as const)
        await scheduler.enqueue(push('a', action), 'flash');
      await count(2);
      await scheduler.enqueue(push('b'), 'flash');
      await scheduler.enqueue(
        push('a', 'review', 'enterprise.org/org/repo'),
        'flash',
      );
      const closed = scheduler.close(
        `https://${repo.toUpperCase()}/`,
        7,
        reason,
      );
      expect(runs.every((r) => r.args[1].aborted)).toBe(true);
      await closed;
      expect(scheduler.isClosed(repo, 7)).toBe(reason === 'closed');
      await scheduler.close(repo, 7);
      expect(scheduler.snapshot().tasks.map((t) => t.state)).toEqual([
        'cancel_requested',
        'cancel_requested',
        'canceled',
        'queued',
      ]);
      expect(runs).toHaveLength(2);
      runs[1]!.finish();
      await count(3);
      expect(runs[2]!.args[0].payload.repository).toBe(
        'enterprise.org/org/repo',
      );
      await scheduler.enqueue(push('late'), 'flash');
      await scheduler.reopen(repo, 7);
      expect(scheduler.isClosed(repo, 7)).toBe(false);
      await scheduler.enqueue(push('late'), 'flash');
      await scheduler.enqueue(push('a'), 'flash');
      await scheduler.enqueue(push('a', 'review', repo, 'fresh'), 'flash');
      expect(scheduler.snapshot().tasks.length).toBe(
        reason === 'closed' ? 5 : 4,
      );
      expect(runs).toHaveLength(3);
      runs[0]!.finish();
      if (reason === 'closed') {
        await count(4);
        expect(runs[3]!.args[0].taskId).not.toBe(runs[0]!.args[0].taskId);
        await expect(runs[0]!.args[2]('zombie')).rejects.toThrow(
          'Task no longer current',
        );
        expect(scheduler.snapshot().tasks[0]?.sessionId).toBeUndefined();
        expect(scheduler.snapshot().tasks[4]?.sessionId).toBeUndefined();
      } else {
        await scheduler.dispose();
        await start();
        expect(scheduler.snapshot().closed[0]?.reason).toBe('merged');
        expect(
          scheduler
            .snapshot()
            .tasks.slice(0, 3)
            .every((t) => t.state === 'canceled'),
        ).toBe(true);
      }
    },
  );

  it('fences delayed startup checks across replacement, close and reopen', async () => {
    const gate = deferred();
    const checking = deferred();
    await start(2, async (task) => {
      if (task.payload.headSha === 'a') {
        checking.resolve();
        await gate.promise;
        return 'merged';
      }
      return 'current';
    });
    await scheduler.enqueue(push('a'), 'flash');
    await checking.promise;
    await scheduler.enqueue(push('b'), 'flash');
    await scheduler.close(repo, 7);
    await scheduler.reopen(repo, 7);
    await scheduler.enqueue(push('c'), 'flash');
    gate.resolve();
    await count(1);
    expect(runs[0]!.args[0].payload.headSha).toBe('c');
  });

  it('recovers only the newest actionable head, after an authoritative check', async () => {
    await start(1);
    await scheduler.enqueue(push('a'), 'flash');
    await count(1);
    await scheduler.enqueue(push('b'), 'flash');
    await scheduler.dispose();
    expect(runs[0]!.args[1].aborted).toBe(true);
    const gate = deferred();
    const checked: string[] = [];
    await start(1, async (task) => {
      checked.push(task.payload.headSha);
      await gate.promise;
      return 'closed';
    });
    await vi.waitFor(() => expect(checked).toEqual(['b']));
    expect(runs).toHaveLength(1);
    gate.resolve();
    await vi.waitFor(() => expect(scheduler.snapshot().closed).toHaveLength(1));
    await scheduler.dispose();
    await start();
    expect(scheduler.snapshot().tasks.map((t) => t.state)).toEqual([
      'superseded',
      'canceled',
    ]);
    expect(runs).toHaveLength(1);
  });

  it.each([false, true])(
    'keeps a dispatched head deduplicated during recovery (session: %s)',
    async (withSession) => {
      await interruptFirstHead(withSession);
      expect((await loadGitHubPrLedger(file)).tasks[0]?.dispatched).toBe(true);

      const checking = deferred();
      const gate = deferred();
      await start(1, async () => {
        checking.resolve();
        await gate.promise;
        return 'blocked';
      });
      await checking.promise;
      await scheduler.enqueue(push('b'), 'flash', true);
      await scheduler.enqueue(push('a', 'review', repo, 'a-2'), 'flash', true);
      gate.resolve();
      expect(scheduler.snapshot().tasks.map((t) => t.state)).toEqual([
        'superseded',
        'superseded',
      ]);
    },
  );

  it('does not recheck a revoked worker after returning to a successful head', async () => {
    await start(1);
    await scheduler.enqueue(push('a'), 'flash', true);
    await count(1);
    runs[0]!.finish();
    await vi.waitFor(() =>
      expect(scheduler.snapshot().tasks[0]?.state).toBe('succeeded'),
    );
    await scheduler.enqueue(push('b'), 'flash', true);
    await count(2);
    await scheduler.enqueue(push('a', 'review', repo, 'fresh'), 'flash', true);
    await scheduler.dispose();

    const check = vi.fn(async () => 'blocked' as const);
    await start(1, check);
    expect((await loadGitHubPrLedger(file)).tasks[1]?.state).toBe('superseded');
    expect(check).not.toHaveBeenCalled();
  });

  it('rejects session updates after run returns while dispatch is being saved', async () => {
    const late = deferred<unknown>();
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      recheck: async () => 'current',
      async run(_task, _signal, onSession) {
        setImmediate(() => {
          void onSession('late').then(
            (value) => late.resolve(value),
            (error: unknown) => late.reject(error),
          );
        });
      },
    });
    await scheduler.enqueue(push('a'), 'flash');
    await expect(late.promise).rejects.toThrow('Task no longer current');
    await scheduler.dispose();
    const [task] = (await loadGitHubPrLedger(file)).tasks;
    expect(task?.state).toBe('succeeded');
    expect(task?.sessionId).toBeUndefined();
  });

  it('rotates interrupted ownership, exposes the prior session only to recovery and ignores late callbacks', async () => {
    const [old, , session] = await interruptFirstHead();
    const checked: Array<string | undefined> = [];
    await start(1, async (task) => {
      checked.push(task.sessionId);
      return 'current';
    });
    await count(2);
    expect(checked).toEqual(['prior']);
    expect(runs[1]!.args[0].taskId).not.toBe(old.taskId);
    await runs[1]!.args[2]('new');
    await expect(session('late')).rejects.toThrow('Task no longer current');
    runs[0]!.finish();
    expect((await loadGitHubPrLedger(file)).tasks[0]).toMatchObject({
      state: 'running',
      sessionId: 'new',
    });
  });

  it('retries a transient recheck failure instead of retiring the head', async () => {
    const checks = vi.fn<GitHubPrSchedulerOptions['recheck']>();
    checks
      .mockRejectedValueOnce(new Error('sensitive'))
      .mockResolvedValue('current');
    const run = vi.fn<GitHubPrSchedulerOptions['run']>(async () => {});
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      recheck: checks,
      run,
    });
    await scheduler.enqueue(push('a'), 'flash');
    await vi.waitFor(() =>
      expect(scheduler.snapshot().tasks[0]?.state).toBe('succeeded'),
    );
    expect(checks).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledOnce();
    expect(await readFile(file, 'utf8')).not.toContain('sensitive');
  });

  it('bounds transient recheck retries and revives a guard-blocked task on a clean open poll', async () => {
    const realSetTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const flush = async () => {
      for (let i = 0; i < 4; i++)
        await new Promise((resolve) => realSetTimeout(resolve, 5));
    };
    try {
      let checks = 0;
      const recheck = vi.fn<GitHubPrSchedulerOptions['recheck']>(async () => {
        checks += 1;
        if (checks <= MAX_RECHECK_ATTEMPTS) throw new Error('transient');
        return 'current';
      });
      const run = vi.fn<GitHubPrSchedulerOptions['run']>(async () => {});
      scheduler = await GitHubPrScheduler.recover({
        file,
        maxConcurrentTasks: 1,
        recheck,
        run,
      });
      await scheduler.enqueue(push('a'), 'flash');
      await flush();
      expect(recheck).toHaveBeenCalledTimes(1);
      expect(scheduler.snapshot().tasks[0]).toMatchObject({
        state: 'queued',
        reason: 'guard',
      });
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(recheck).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      await flush();
      expect(recheck).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      await flush();
      expect(recheck).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(2_000);
      await flush();
      expect(recheck).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(4_000);
      await flush();
      expect(recheck).toHaveBeenCalledTimes(MAX_RECHECK_ATTEMPTS);
      expect(scheduler.snapshot().tasks[0]).toMatchObject({
        state: 'blocked',
        reason: 'guard',
      });
      expect(run).not.toHaveBeenCalled();
      const blockedId = scheduler.snapshot().tasks[0]!.taskId;
      await scheduler.enqueue(
        push('a', 'review', repo, 'poll-clean'),
        'flash',
        true,
      );
      expect(scheduler.snapshot().tasks[0]).toMatchObject({ state: 'queued' });
      for (let i = 0; i < 50; i++) {
        if (scheduler.snapshot().tasks[0]?.state === 'succeeded') break;
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
      expect(scheduler.snapshot().tasks).toHaveLength(1);
      expect(scheduler.snapshot().tasks[0]).toMatchObject({
        state: 'succeeded',
        reason: 'worker',
        taskId: blockedId,
      });
      expect(recheck).toHaveBeenCalledTimes(MAX_RECHECK_ATTEMPTS + 1);
      expect(run).toHaveBeenCalledOnce();
      await scheduler.dispose();
      await flush();
      const ledger = await readFile(file, 'utf8');
      expect(JSON.parse(ledger).tasks).toHaveLength(1);
      expect(JSON.parse(ledger).tasks[0]).toMatchObject({
        state: 'succeeded',
        reason: 'worker',
      });
      expect(ledger).not.toContain('transient');
    } finally {
      vi.useRealTimers();
    }
  });

  it('revives a guard-blocked row with the current workspace payload', async () => {
    const seeded = push('a');
    const task = {
      ...seeded,
      payload: { ...seeded.payload, workspaceId: 'old-ws' },
      taskId: crypto.randomUUID(),
      modelServiceId: 'flash',
      state: 'blocked',
      reason: 'guard',
    };
    await saveGitHubPrLedger(
      file,
      JSON.stringify({
        version: 1,
        closed: [],
        deliveries: [],
        tasks: [task],
      }),
    );
    const recheck = vi.fn<GitHubPrSchedulerOptions['recheck']>(async (input) =>
      input.payload.workspaceId === 'new-ws' ? 'current' : 'blocked',
    );
    const run = vi.fn<GitHubPrSchedulerOptions['run']>(async () => {});
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      recheck,
      run,
    });
    await scheduler.enqueue(
      normalizeGitHubPrTask({
        kind: 'pr_push',
        repository: repo,
        prNumber: 7,
        headSha: 'a',
        action: 'review',
        deliveryId: 'fresh',
        workspaceId: 'new-ws',
      }),
      'flash',
      true,
    );
    await vi.waitFor(() =>
      expect(scheduler.snapshot().tasks[0]).toMatchObject({
        state: 'succeeded',
        reason: 'worker',
        payload: { workspaceId: 'new-ws', deliveryId: 'fresh' },
      }),
    );
    expect(recheck).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it('cancels guard-blocked tasks on close and never revives them', async () => {
    const task = {
      ...push('a'),
      taskId: crypto.randomUUID(),
      modelServiceId: 'flash',
      state: 'blocked',
      reason: 'guard',
    };
    await saveGitHubPrLedger(
      file,
      JSON.stringify({
        version: 1,
        closed: [],
        deliveries: [],
        tasks: [task],
      }),
    );
    const run = vi.fn<GitHubPrSchedulerOptions['run']>(async () => {});
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      recheck: async () => 'current',
      run,
    });
    await scheduler.close(repo, 7, 'merged');
    expect(scheduler.snapshot().tasks[0]).toMatchObject({
      state: 'canceled',
      reason: 'merged',
    });
    await scheduler.enqueue(push('a', 'review', repo, 'fresh'), 'flash', true);
    expect(scheduler.snapshot().tasks).toHaveLength(1);
    expect(scheduler.snapshot().tasks[0]).toMatchObject({
      state: 'canceled',
      reason: 'merged',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('normalizes stale guard-blocked rows covered by close markers on recovery', async () => {
    const task = {
      ...push('a'),
      taskId: crypto.randomUUID(),
      modelServiceId: 'flash',
      state: 'blocked',
      reason: 'guard',
    };
    await saveGitHubPrLedger(
      file,
      JSON.stringify({
        version: 1,
        closed: [{ key: `${repo}#7`, reason: 'merged' }],
        deliveries: [],
        tasks: [task],
      }),
    );
    const run = vi.fn<GitHubPrSchedulerOptions['run']>(async () => {});
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      recheck: async () => 'current',
      run,
    });
    expect(scheduler.snapshot().tasks[0]).toMatchObject({
      state: 'canceled',
      reason: 'merged',
    });
    await scheduler.enqueue(push('a', 'review', repo, 'fresh'), 'flash', true);
    expect(scheduler.snapshot().tasks).toHaveLength(1);
    expect(scheduler.snapshot().tasks[0]).toMatchObject({
      state: 'canceled',
      reason: 'merged',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('normalizes guard-blocked rows marked previousOpen on recovery', async () => {
    const task = {
      ...push('a'),
      taskId: crypto.randomUUID(),
      modelServiceId: 'flash',
      state: 'blocked',
      reason: 'guard',
      previousOpen: true,
    };
    await saveGitHubPrLedger(
      file,
      JSON.stringify({
        version: 1,
        closed: [],
        deliveries: [],
        tasks: [task],
      }),
    );
    const run = vi.fn<GitHubPrSchedulerOptions['run']>(async () => {});
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      recheck: async () => 'current',
      run,
    });
    expect(scheduler.snapshot().tasks[0]).toMatchObject({
      state: 'canceled',
      reason: 'restarted',
    });
    expect(scheduler.hasBlockedGuard(repo, 7, 'a')).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('fails closed on guard verdicts and does not persist raw worker errors', async () => {
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      async recheck(task) {
        if (task.payload.headSha === 'a') return 'blocked';
        if (task.payload.headSha === 'b') return 'stale';
        return 'current';
      },
      async run() {
        throw new Error('sensitive');
      },
    });
    for (const [head, state] of [
      ['a', 'blocked'],
      ['b', 'superseded'],
      ['c', 'failed'],
    ] as const) {
      await scheduler.enqueue(push(head), 'flash');
      await vi.waitFor(() =>
        expect(scheduler.snapshot().tasks.at(-1)?.state).toBe(state),
      );
    }
    expect(
      scheduler.snapshot().tasks.find((task) => task.payload.headSha === 'a'),
    ).toMatchObject({ state: 'superseded', reason: 'new_head' });
    await scheduler.dispose();
    expect(await readFile(file, 'utf8')).not.toContain('sensitive');
  });

  it('evicts terminal history rather than active work at capacity', async () => {
    const tasks = Array.from({ length: MAX_TASKS }, (_, i) => ({
      ...push(`head${i}`),
      taskId: crypto.randomUUID(),
      modelServiceId: 'flash',
      state: i === 0 ? 'queued' : 'failed',
    }));
    await saveGitHubPrLedger(
      file,
      JSON.stringify({ version: 1, closed: [], deliveries: [], tasks }),
    );
    await start();
    await count(1);
    await scheduler.enqueue(push('next'), 'flash');
    const saved = await loadGitHubPrLedger(file);
    expect(saved.tasks).toHaveLength(MAX_TASKS);
    expect(saved.tasks[0]?.taskId).toEqual(tasks[0]?.taskId);
    expect(saved.tasks.at(-1)?.payload.headSha).toBe('next');
  });

  it('refuses corrupt state and stops on persistence failure before dispatch', async () => {
    await writeFile(file, '{}', { mode: 0o600 });
    await expect(start()).rejects.toThrow('Invalid GitHub PR ledger');
    await rm(file);
    await start();
    await rm(dir, { recursive: true });
    await writeFile(dir, 'not a directory');
    await expect(scheduler.enqueue(push('a'), 'flash')).rejects.toThrow();
    expect(scheduler.snapshot().stopped).toBe(true);
    expect(runs).toHaveLength(0);
  });

  it('allows fresh deliveries to retry blocked and failed heads', async () => {
    let blockHeadA = true;
    let failHeadB = true;
    scheduler = await GitHubPrScheduler.recover({
      file,
      maxConcurrentTasks: 1,
      async recheck(task) {
        if (task.payload.headSha === 'a' && blockHeadA) {
          blockHeadA = false;
          return 'blocked';
        }
        return 'current';
      },
      async run(task) {
        if (task.payload.headSha === 'b' && failHeadB) {
          failHeadB = false;
          throw new PrTaskFailure('model_unavailable');
        }
      },
    });
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash');
    await vi.waitFor(async () =>
      expect((await loadGitHubPrLedger(file)).tasks.at(-1)?.state).toBe(
        'blocked',
      ),
    );
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash');
    expect(scheduler.snapshot().tasks).toHaveLength(1);
    await scheduler.enqueue(push('a', 'review', repo, 'a-2'), 'flash');
    await vi.waitFor(async () =>
      expect((await loadGitHubPrLedger(file)).tasks.at(-1)?.state).toBe(
        'succeeded',
      ),
    );
    await scheduler.enqueue(push('b', 'review', repo, 'b-1'), 'flash');
    await vi.waitFor(async () =>
      expect((await loadGitHubPrLedger(file)).tasks.at(-1)?.state).toBe(
        'failed',
      ),
    );
    await scheduler.enqueue(push('b', 'review', repo, 'b-2'), 'flash');
    await vi.waitFor(async () =>
      expect((await loadGitHubPrLedger(file)).tasks.at(-1)?.state).toBe(
        'succeeded',
      ),
    );
    await scheduler.enqueue(push('b', 'review', repo, 'b-2'), 'flash');
    expect(
      scheduler
        .snapshot()
        .tasks.map((task) => [task.payload.headSha, task.state]),
    ).toEqual([
      ['a', 'superseded'],
      ['a', 'succeeded'],
      ['b', 'failed'],
      ['b', 'succeeded'],
    ]);
  });

  it('clears only closed markers on a fresh confirmed-open push', async () => {
    await start(1);
    await scheduler.close(repo, 7, 'closed');
    await scheduler.enqueue(push('plain'), 'flash');
    await scheduler.enqueue(push('replay'), 'flash');
    await scheduler.enqueue(push('replay'), 'flash', true);
    expect(scheduler.snapshot().tasks).toHaveLength(0);
    expect(scheduler.snapshot().closed).toEqual([
      { key: `${repo}#7`, reason: 'closed' },
    ]);
    await scheduler.enqueue(push('fresh'), 'flash', true);
    await count(1);
    const saved = await loadGitHubPrLedger(file);
    expect(saved.closed).toEqual([]);
    expect(saved.tasks).toHaveLength(1);
    expect(saved.tasks[0]).toMatchObject({
      state: 'running',
      payload: { headSha: 'fresh' },
      modelServiceId: 'flash',
    });
    runs[0]!.finish();
    await vi.waitFor(async () =>
      expect((await loadGitHubPrLedger(file)).tasks[0]?.state).toBe(
        'succeeded',
      ),
    );
    await scheduler.dispose();

    await start(1);
    await scheduler.close('enterprise.org/org/repo', 7, 'merged');
    await scheduler.enqueue(
      push('merged-head', 'review', 'enterprise.org/org/repo', 'delivery-m'),
      'flash',
      true,
    );
    expect(scheduler.snapshot().tasks).toHaveLength(1);
    expect(scheduler.snapshot().closed).toEqual([
      { key: 'enterprise.org/org/repo#7', reason: 'merged' },
    ]);
  });

  it('queues an authoritative A -> B -> A return over a queued B', async () => {
    await start(1);
    await scheduler.enqueue(
      push('blocker', 'review', 'enterprise.org/org/repo', 'blocker'),
      'flash',
    );
    await count(1);
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
    const firstAId = scheduler.snapshot().tasks[1]?.taskId;
    await scheduler.enqueue(push('b', 'review', repo, 'b-1'), 'flash', true);
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
    expect(
      scheduler
        .snapshot()
        .tasks.map((task) => [task.payload.headSha, task.state]),
    ).toEqual([
      ['blocker', 'running'],
      ['a', 'superseded'],
      ['b', 'queued'],
    ]);
    await scheduler.enqueue(push('a', 'review', repo, 'a-2'), 'flash', true);
    expect(
      scheduler
        .snapshot()
        .tasks.map((task) => [task.payload.headSha, task.state]),
    ).toEqual([
      ['blocker', 'running'],
      ['a', 'superseded'],
      ['b', 'superseded'],
      ['a', 'queued'],
    ]);
    runs[0]!.finish();
    await count(2);
    expect(runs[1]!.args[0].payload.headSha).toBe('a');
    expect(runs[1]!.args[0].taskId).not.toBe(firstAId);
  });

  it('revokes a running B on an authoritative return to an unrun A', async () => {
    await start(1);
    await scheduler.enqueue(
      push('blocker', 'review', 'enterprise.org/org/repo', 'blocker'),
      'flash',
    );
    await count(1);
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
    const firstAId = scheduler.snapshot().tasks[1]?.taskId;
    await scheduler.enqueue(push('b', 'review', repo, 'b-1'), 'flash', true);
    runs[0]!.finish();
    await count(2);
    const [bTask, bSignal, bSession] = runs[1]!.args;
    expect(bTask.payload.headSha).toBe('b');
    expect(scheduler.isCurrent(bTask.taskId)).toBe(true);
    await bSession('b-initial');
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
    expect(scheduler.isCurrent(bTask.taskId)).toBe(true);
    await scheduler.enqueue(push('a', 'review', repo, 'a-2'), 'flash', true);
    expect(scheduler.isCurrent(bTask.taskId)).toBe(false);
    expect(bSignal.aborted).toBe(false);
    await expect(bSession('b-late')).rejects.toThrow('Task no longer current');
    const saved = await loadGitHubPrLedger(file);
    expect(
      saved.tasks.find((task) => task.taskId === bTask.taskId),
    ).toMatchObject({
      state: 'running',
      reason: 'new_head',
      sessionId: 'b-initial',
    });
    expect(scheduler.snapshot().tasks.at(-1)).toMatchObject({
      state: 'queued',
      payload: { headSha: 'a' },
    });
    expect(scheduler.snapshot().tasks.at(-1)?.taskId).not.toBe(firstAId);
    runs[1]!.finish();
    await count(3);
    expect(runs[2]!.args[0]).toMatchObject({
      payload: { headSha: 'a' },
    });
    expect(runs[2]!.args[0].taskId).not.toBe(firstAId);
  });

  it('requeues an authoritative A after B cancels an unstarted running attempt', async () => {
    const webhooks = deferred();
    let scheduled = false;
    await start(1, async (task) => {
      if (task.payload.headSha === 'a' && !scheduled) {
        scheduled = true;
        setImmediate(() => {
          void (async () => {
            await scheduler.enqueue(
              push('b', 'review', repo, 'b-1'),
              'flash',
              true,
            );
            await scheduler.enqueue(
              push('a', 'review', repo, 'a-2'),
              'flash',
              true,
            );
            webhooks.resolve();
          })().catch(webhooks.reject);
        });
      }
      return 'current';
    });
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
    const firstAId = scheduler.snapshot().tasks[0]?.taskId;
    await webhooks.promise;
    await count(1);
    expect(runs[0]!.args[0].payload).toMatchObject({
      headSha: 'a',
      deliveryId: 'a-2',
    });
    expect(runs[0]!.args[0].taskId).not.toBe(firstAId);
    expect(
      scheduler
        .snapshot()
        .tasks.map((task) => [task.payload.headSha, task.state]),
    ).toEqual([
      ['a', 'superseded'],
      ['b', 'superseded'],
      ['a', 'running'],
    ]);
  });

  it('requeues an authoritative A after a stale guard while B is checking', async () => {
    const bEntered = deferred();
    const bGate = deferred();
    let aChecks = 0;
    await start(1, async (task) => {
      if (task.payload.headSha === 'a')
        return aChecks++ === 0 ? 'stale' : 'current';
      if (task.payload.headSha === 'b') {
        bEntered.resolve();
        await bGate.promise;
        return 'current';
      }
      return 'current';
    });
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
    await vi.waitFor(() =>
      expect(scheduler.snapshot().tasks[0]).toMatchObject({
        state: 'superseded',
        reason: 'guard',
      }),
    );
    await scheduler.enqueue(push('b', 'review', repo, 'b-1'), 'flash', true);
    await bEntered.promise;
    await scheduler.enqueue(push('a', 'review', repo, 'a-2'), 'flash', true);
    expect(scheduler.snapshot().tasks.map((task) => task.state)).toEqual([
      'superseded',
      'superseded',
      'queued',
    ]);
    bGate.resolve();
    await count(1);
    expect(runs[0]!.args[0].payload).toMatchObject({
      headSha: 'a',
      deliveryId: 'a-2',
    });
  });

  it.each(['closed', 'merged'] as const)(
    'aborts a superseded in-flight recheck on %s without freeing the slot early',
    async (reason) => {
      const bEntered = deferred();
      const bGate = deferred();
      let bSignal: AbortSignal | undefined;
      await start(1, async (task, signal) => {
        if (task.payload.headSha === 'b') {
          bSignal = signal;
          bEntered.resolve();
          await bGate.promise;
        }
        return 'current';
      });
      await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
      await count(1);
      runs[0]!.finish();
      await vi.waitFor(() =>
        expect(scheduler.snapshot().tasks[0]?.state).toBe('succeeded'),
      );
      await scheduler.enqueue(push('b', 'review', repo, 'b-1'), 'flash', true);
      await bEntered.promise;
      await scheduler.enqueue(push('a', 'review', repo, 'a-2'), 'flash', true);
      expect(scheduler.snapshot().tasks.map((task) => task.state)).toEqual([
        'succeeded',
        'superseded',
      ]);
      expect(bSignal?.aborted).toBe(false);
      await scheduler.enqueue(
        push('c', 'review', 'enterprise.org/org/repo', 'c-1'),
        'flash',
      );
      expect(runs).toHaveLength(1);
      const closing = scheduler.close(repo, 7, reason);
      expect(bSignal?.aborted).toBe(true);
      await closing;
      expect(runs).toHaveLength(1);
      bGate.resolve();
      await count(2);
      expect(runs[1]!.args[0].payload.repository).toBe(
        'enterprise.org/org/repo',
      );
    },
  );

  it('preserves close-period history across marker eviction and reopen', async () => {
    const entered = deferred();
    const gate = deferred();
    await start(1, async () => {
      entered.resolve();
      await gate.promise;
      return 'current';
    });
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash');
    await entered.promise;
    await scheduler.close(repo, 7, 'closed');
    const closed = await loadGitHubPrLedger(file);
    expect(closed.tasks[0]).toMatchObject({
      state: 'canceled',
      reason: 'closed',
      previousOpen: true,
    });
    const oldTaskId = closed.tasks[0]?.taskId;
    await scheduler.dispose();
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    const padded = {
      ...closed,
      closed: [
        { key: `${repo}#7`, reason: 'closed' as const },
        ...Array.from({ length: MAX_CLOSED - 1 }, (_, i) => ({
          key: `github.com/org/other${i}#1`,
          reason: 'closed' as const,
        })),
      ],
    };
    await saveGitHubPrLedger(file, JSON.stringify(padded));
    await start(1);
    await scheduler.close('github.com/org/evictor', 1);
    expect(scheduler.snapshot().closed).toHaveLength(MAX_CLOSED);
    expect(
      scheduler.snapshot().closed.some((entry) => entry.key === `${repo}#7`),
    ).toBe(false);
    await scheduler.dispose();

    await start(1);
    await scheduler.reopen(repo, 7);
    await scheduler.enqueue(push('a', 'review', repo, 'a-1'), 'flash', true);
    expect(scheduler.snapshot().tasks).toHaveLength(1);
    await scheduler.enqueue(push('a', 'review', repo, 'fresh'), 'flash', true);
    await count(1);
    expect(runs[0]!.args[0].payload).toMatchObject({
      headSha: 'a',
      deliveryId: 'fresh',
    });
    expect(runs[0]!.args[0].taskId).not.toBe(oldTaskId);
  });

  it('keeps merged markers across upgrades and close-marker eviction', async () => {
    const base: Array<{
      key: string;
      reason: 'closed' | 'merged';
    }> = Array.from({ length: MAX_CLOSED }, (_, i) => ({
      key: `github.com/org/other${i}#1`,
      reason: 'merged',
    }));
    base[0] = { key: `${repo}#7`, reason: 'closed' };
    await saveGitHubPrLedger(
      file,
      JSON.stringify({ version: 1, tasks: [], closed: base, deliveries: [] }),
    );
    await start();
    await scheduler.close(repo, 7, 'merged');
    expect(scheduler.snapshot().closed.at(-1)).toEqual({
      key: `${repo}#7`,
      reason: 'merged',
    });
    await scheduler.close('github.com/org/new', 1);
    expect(scheduler.snapshot().closed).toHaveLength(MAX_CLOSED);
    expect(scheduler.snapshot().closed).toContainEqual({
      key: `${repo}#7`,
      reason: 'merged',
    });
    await scheduler.dispose();

    const mixed: Array<{
      key: string;
      reason: 'closed' | 'merged';
    }> = Array.from({ length: MAX_CLOSED }, (_, i) => ({
      key: `github.com/org/other${i}#1`,
      reason: 'merged',
    }));
    mixed[0] = { key: 'github.com/org/old-merged#1', reason: 'merged' };
    mixed[1] = { key: 'github.com/org/old-closed#1', reason: 'closed' };
    await saveGitHubPrLedger(
      file,
      JSON.stringify({ version: 1, tasks: [], closed: mixed, deliveries: [] }),
    );
    await start();
    await scheduler.close('github.com/org/new-two', 1);
    const evicted = scheduler.snapshot().closed;
    expect(evicted).toHaveLength(MAX_CLOSED);
    expect(evicted).toContainEqual({
      key: 'github.com/org/old-merged#1',
      reason: 'merged',
    });
    expect(
      evicted.some((entry) => entry.key === 'github.com/org/old-closed#1'),
    ).toBe(false);
    expect(evicted).toContainEqual({
      key: 'github.com/org/new-two#1',
      reason: 'closed',
    });
  });

  it('persists recovered ownership before recheck and exposes the prior session', async () => {
    const [old] = await interruptFirstHead();
    const gate = deferred();
    let seen: string | undefined;
    await start(1, async (task) => {
      seen = task.sessionId;
      await gate.promise;
      return 'current';
    });
    const saved = await loadGitHubPrLedger(file);
    expect(saved.tasks[0]).toMatchObject({
      state: 'queued',
      sessionId: 'prior',
    });
    expect(saved.tasks[0]?.taskId).not.toBe(old.taskId);
    await vi.waitFor(() => expect(seen).toBe('prior'));
    gate.resolve();
    await count(2);
    runs[1]!.finish();
    await vi.waitFor(async () =>
      expect((await loadGitHubPrLedger(file)).tasks[0]?.state).toBe(
        'succeeded',
      ),
    );
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlinked, FIFO and non-private ledgers',
    async () => {
      await saveGitHubPrLedger(
        file,
        JSON.stringify({ version: 1, tasks: [], closed: [], deliveries: [] }),
      );
      const link = join(dir, 'link.json');
      await symlink(file, link);
      await expect(loadGitHubPrLedger(link)).rejects.toThrow(
        'Invalid GitHub PR ledger',
      );
      const fifo = join(dir, 'fifo.json');
      execFileSync('mkfifo', [fifo]);
      await expect(loadGitHubPrLedger(fifo)).rejects.toThrow(
        'Invalid GitHub PR ledger',
      );
      await chmod(file, 0o644);
      await expect(loadGitHubPrLedger(file)).rejects.toThrow(
        'Invalid GitHub PR ledger',
      );
      await chmod(file, 0o600);
      expect((await loadGitHubPrLedger(file)).version).toBe(1);
    },
  );

  it('rejects oversized ledger files on load and save', async () => {
    await writeFile(file, Buffer.alloc(8 * 1024 * 1024 + 1), {
      mode: 0o600,
    });
    await expect(loadGitHubPrLedger(file)).rejects.toThrow(
      'Oversized GitHub PR ledger',
    );
    await rm(file);
    await expect(
      saveGitHubPrLedger(file, 'x'.repeat(8 * 1024 * 1024 + 1)),
    ).rejects.toThrow('Oversized GitHub PR ledger');
  });

  it('sweeps only aged writer temp files during recovery', async () => {
    await saveGitHubPrLedger(
      file,
      JSON.stringify({ version: 1, tasks: [], closed: [], deliveries: [] }),
    );
    const stale = `${file}.${crypto.randomUUID()}.tmp`;
    const fresh = `${file}.${crypto.randomUUID()}.tmp`;
    const unrelated = join(dir, `other.json.${crypto.randomUUID()}.tmp`);
    await writeFile(stale, 'stale', { mode: 0o600 });
    await writeFile(fresh, 'fresh', { mode: 0o600 });
    await writeFile(unrelated, 'other', { mode: 0o600 });
    const old = new Date(Date.now() - 120_000);
    await utimes(stale, old, old);
    await start();
    await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(fresh)).size).toBe(5);
    expect((await stat(unrelated)).size).toBe(5);
  });

  it('validates scheduler limits and task inputs before dispatch', async () => {
    await expect(
      GitHubPrScheduler.recover({
        file,
        maxConcurrentTasks: 0,
        recheck: async () => 'current',
        run: async () => {},
      }),
    ).rejects.toThrow('Invalid maxConcurrentTasks');
    await start(1);
    const closedEvent = normalizeGitHubPrTask({
      kind: 'pr_closed',
      repository: repo,
      prNumber: 7,
      headSha: 'a',
      action: 'review',
      deliveryId: 'd',
      workspaceId: 'ws',
    });
    await expect(scheduler.enqueue(closedEvent, 'flash')).rejects.toThrow(
      'Invalid GitHub PR push',
    );
    await expect(scheduler.enqueue(push('a'), '   ')).rejects.toThrow(
      'Invalid GitHub PR push',
    );
    const longRepo = normalizeGitHubPrTask({
      kind: 'pr_push',
      repository: `github.com/org/${'a'.repeat(500)}`,
      prNumber: 7,
      headSha: 'a',
      action: 'review',
      deliveryId: 'd',
      workspaceId: 'ws',
    });
    await expect(scheduler.enqueue(longRepo, 'flash')).rejects.toThrow(
      'Invalid GitHub PR identity',
    );
  });
});
