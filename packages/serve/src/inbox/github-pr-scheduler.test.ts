/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
    await session('late');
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
        await runs[0]!.args[2]('zombie');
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

  it('rotates interrupted ownership, exposes the prior session only to recovery and ignores late callbacks', async () => {
    await start();
    await scheduler.enqueue(push('a'), 'flash');
    await count(1);
    const [old, , session] = runs[0]!.args;
    await session('prior');
    await scheduler.dispose();
    const checked: Array<string | undefined> = [];
    await start(1, async (task) => {
      checked.push(task.sessionId);
      return 'current';
    });
    await count(2);
    expect(checked).toEqual(['prior']);
    expect(runs[1]!.args[0].taskId).not.toBe(old.taskId);
    await runs[1]!.args[2]('new');
    await session('late');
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
    await writeFile(file, '{}');
    await expect(start()).rejects.toThrow('Invalid GitHub PR ledger');
    await rm(file);
    await start();
    await rm(dir, { recursive: true });
    await writeFile(dir, 'not a directory');
    await expect(scheduler.enqueue(push('a'), 'flash')).rejects.toThrow();
    expect(scheduler.snapshot().stopped).toBe(true);
    expect(runs).toHaveLength(0);
  });
});
