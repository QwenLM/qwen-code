/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AutofixConcurrencyGate', () => {
  let gate: AutofixConcurrencyGate | undefined;

  afterEach(() => {
    gate?.dispose();
    gate = undefined;
    vi.useRealTimers();
  });

  it('validates maxConcurrentRounds within 1..16 and defaults to 2', () => {
    gate = new AutofixConcurrencyGate();
    expect(gate.getSnapshot()).toEqual({
      v: 1,
      paused: false,
      maxConcurrentRounds: 2,
      centralDriverEnabled: false,
      running: [],
      queued: [],
    });

    const minGate = new AutofixConcurrencyGate({ maxConcurrentRounds: 1 });
    expect(minGate.getSnapshot().maxConcurrentRounds).toBe(1);
    minGate.dispose();

    const maxGate = new AutofixConcurrencyGate({ maxConcurrentRounds: 16 });
    expect(maxGate.getSnapshot().maxConcurrentRounds).toBe(16);
    maxGate.dispose();

    for (const invalid of [
      0,
      -1,
      17,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        () => new AutofixConcurrencyGate({ maxConcurrentRounds: invalid }),
      ).toThrow(RangeError);
    }
  });

  it('caps 6 simultaneous PRs at maxConcurrentRounds=2 and drains FIFO as leases finish', async () => {
    let clock = Date.parse('2026-12-15T00:00:00.000Z');
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 2,
      centralDriverEnabled: true,
      now: () => (clock += 1000),
    });

    const gates = new Map<string, ReturnType<typeof deferred>>();
    const startedOrder: string[] = [];
    let peakActive = 0;
    let activeNow = 0;
    const donePromises: Array<Promise<void>> = [];

    for (let i = 1; i <= 6; i += 1) {
      const prKey = `github.com/org/repo#${i}`;
      const d = deferred();
      gates.set(prKey, d);
      const res = gate.enqueue(
        {
          prKey,
          sessionId: `sess-${i}`,
          workspaceCwd: `/ws/${i}`,
          reason: 'ci_failure',
        },
        async () => {
          startedOrder.push(prKey);
          activeNow += 1;
          peakActive = Math.max(peakActive, activeNow);
          try {
            await d.promise;
          } finally {
            activeNow -= 1;
          }
        },
      );
      donePromises.push(res.done);
      if (i <= 2) {
        expect(res.status).toBe('started');
      } else {
        expect(res.status).toBe('queued');
      }
    }

    const snap = gate.getSnapshot();
    expect(snap.v).toBe(1);
    expect(snap.paused).toBe(false);
    expect(snap.maxConcurrentRounds).toBe(2);
    expect(snap.centralDriverEnabled).toBe(true);
    expect(snap.running.map((r) => r.prKey)).toEqual([
      'github.com/org/repo#1',
      'github.com/org/repo#2',
    ]);
    expect(snap.queued.map((q) => q.prKey)).toEqual([
      'github.com/org/repo#3',
      'github.com/org/repo#4',
      'github.com/org/repo#5',
      'github.com/org/repo#6',
    ]);

    // Mutating returned snapshot must not affect internal gate state.
    snap.running.pop();
    snap.queued.splice(0);
    expect(gate.getSnapshot().running).toHaveLength(2);
    expect(gate.getSnapshot().queued).toHaveLength(4);

    // Finish rounds one by one and confirm bounded FIFO progression.
    for (let i = 1; i <= 6; i += 1) {
      gates.get(`github.com/org/repo#${i}`)!.resolve();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(donePromises);

    expect(peakActive).toBe(2);
    expect(startedOrder).toEqual([
      'github.com/org/repo#1',
      'github.com/org/repo#2',
      'github.com/org/repo#3',
      'github.com/org/repo#4',
      'github.com/org/repo#5',
      'github.com/org/repo#6',
    ]);
    expect(gate.getSnapshot().running).toEqual([]);
    expect(gate.getSnapshot().queued).toEqual([]);
  });

  it('deduplicates repeated requests for the same prKey while running or queued', async () => {
    gate = new AutofixConcurrencyGate({ maxConcurrentRounds: 1 });
    const d1 = deferred();
    const d2 = deferred();
    const calls: string[] = [];

    const first = gate.enqueue(
      {
        prKey: 'github.com/org/repo#10',
        sessionId: 'sess-10',
        workspaceCwd: '/ws/10',
        reason: 'ci_failure',
      },
      async () => {
        calls.push('pr10-first');
        await d1.promise;
      },
    );
    expect(first.status).toBe('started');

    // Duplicate while running must not enqueue a second slot or queued entry.
    const dupRunning = gate.enqueue(
      {
        prKey: 'github.com/org/repo#10',
        sessionId: 'sess-10',
        workspaceCwd: '/ws/10',
        reason: 'head_change',
      },
      async () => {
        calls.push('pr10-dup');
      },
    );
    expect(dupRunning.status).toBe('deduplicated');
    if (dupRunning.status === 'deduplicated') {
      expect(dupRunning.location).toBe('running');
    }
    expect(gate.getSnapshot().queued).toHaveLength(0);

    // Enqueue PR #11 then PR #12, then duplicate PR #11 (must keep FIFO order
    // ahead of #12 and update its reason and runner).
    const q11 = gate.enqueue(
      {
        prKey: 'github.com/org/repo#11',
        sessionId: 'sess-11',
        workspaceCwd: '/ws/11',
        reason: 'ci_failure',
      },
      async () => {
        calls.push('pr11-stale');
      },
    );
    expect(q11.status).toBe('queued');

    const q12 = gate.enqueue(
      {
        prKey: 'github.com/org/repo#12',
        sessionId: 'sess-12',
        workspaceCwd: '/ws/12',
        reason: 'merge_conflict',
      },
      async () => {
        calls.push('pr12');
      },
    );
    expect(q12.status).toBe('queued');

    const dupQueued = gate.enqueue(
      {
        prKey: 'github.com/org/repo#11',
        sessionId: 'sess-11',
        workspaceCwd: '/ws/11',
        reason: 'review_change',
      },
      async () => {
        calls.push('pr11-updated');
        await d2.promise;
      },
    );
    expect(dupQueued.status).toBe('deduplicated');
    if (dupQueued.status === 'deduplicated') {
      expect(dupQueued.location).toBe('queued');
    }

    const snap = gate.getSnapshot();
    expect(snap.queued.map((q) => [q.prKey, q.reason])).toEqual([
      ['github.com/org/repo#11', 'review_change'],
      ['github.com/org/repo#12', 'merge_conflict'],
    ]);

    d1.resolve();
    d2.resolve();
    await Promise.all([first.done, q11.done, q12.done]);
    expect(calls).toEqual(['pr10-first', 'pr11-updated', 'pr12']);
  });

  it('freezes dispatch on pause without aborting running rounds and drains on resume', async () => {
    gate = new AutofixConcurrencyGate({ maxConcurrentRounds: 2 });
    const d1 = deferred();
    const d2 = deferred();
    const started: string[] = [];

    const r1 = gate.enqueue(
      {
        prKey: 'github.com/o/r#1',
        sessionId: 's1',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        started.push('#1');
        await d1.promise;
      },
    );
    const r2 = gate.enqueue(
      {
        prKey: 'github.com/o/r#2',
        sessionId: 's2',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        started.push('#2');
        await d2.promise;
      },
    );
    const r3 = gate.enqueue(
      {
        prKey: 'github.com/o/r#3',
        sessionId: 's3',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        started.push('#3');
      },
    );
    const r4 = gate.enqueue(
      {
        prKey: 'github.com/o/r#4',
        sessionId: 's4',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        started.push('#4');
      },
    );

    expect(gate.pause()).toEqual({ ok: true, paused: true });
    expect(gate.isPaused()).toBe(true);

    // Finish both running rounds while paused: queued items must stay frozen.
    d1.resolve();
    d2.resolve();
    await Promise.all([r1.done, r2.done]);

    const pausedSnap = gate.getSnapshot();
    expect(pausedSnap.paused).toBe(true);
    expect(pausedSnap.running).toEqual([]);
    expect(pausedSnap.queued.map((q) => q.prKey)).toEqual([
      'github.com/o/r#3',
      'github.com/o/r#4',
    ]);
    expect(started).toEqual(['#1', '#2']);

    // Resuming drains #3 and #4.
    expect(gate.resume()).toEqual({ ok: true, paused: false });
    await Promise.all([r3.done, r4.done]);
    expect(started).toEqual(['#1', '#2', '#3', '#4']);
    expect(gate.getSnapshot().running).toEqual([]);
    expect(gate.getSnapshot().queued).toEqual([]);
  });

  it('releases safely on synchronous throws, async rejections, and lease timeouts with idempotent token-guarded release', async () => {
    vi.useFakeTimers();
    const expired: string[] = [];
    const errors: string[] = [];
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 1,
      leaseTimeoutMs: 5_000,
      onLeaseExpired: (entry) => expired.push(entry.prKey),
      onRunnerError: (entry, err) =>
        errors.push(
          `${entry.prKey}:${err instanceof Error ? err.message : String(err)}`,
        ),
    });

    const syncThrow = gate.enqueue(
      {
        prKey: 'github.com/o/r#1',
        sessionId: 's1',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      () => {
        throw new Error('sync boom');
      },
    );
    const asyncReject = gate.enqueue(
      {
        prKey: 'github.com/o/r#2',
        sessionId: 's2',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        throw new Error('async boom');
      },
    );
    const neverResolves = deferred();
    let staleLeaseRelease: (() => void) | undefined;
    const hung = gate.enqueue(
      {
        prKey: 'github.com/o/r#3',
        sessionId: 's3',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async (lease) => {
        staleLeaseRelease = lease.release;
        await neverResolves.promise;
      },
    );
    const afterTimeout = deferred();
    let ranAfterTimeout = false;
    const fourth = gate.enqueue(
      {
        prKey: 'github.com/o/r#4',
        sessionId: 's4',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        ranAfterTimeout = true;
        await afterTimeout.promise;
      },
    );

    await Promise.all([syncThrow.done, asyncReject.done]);
    expect(errors).toEqual([
      'github.com/o/r#1:sync boom',
      'github.com/o/r#2:async boom',
    ]);
    expect(gate.getSnapshot().running.map((r) => r.prKey)).toEqual([
      'github.com/o/r#3',
    ]);

    // Advance past lease timeout: #3 expires and #4 starts automatically.
    await vi.advanceTimersByTimeAsync(5_000);
    await hung.done;
    expect(expired).toEqual(['github.com/o/r#3']);
    expect(ranAfterTimeout).toBe(true);
    expect(gate.getSnapshot().running.map((r) => r.prKey)).toEqual([
      'github.com/o/r#4',
    ]);

    // The slot was released, but #3's orphaned runner is still active: a new
    // request for the same prKey must stay deduplicated by the runner fence.
    let duplicateRuns = 0;
    const duplicate = gate.enqueue(
      {
        prKey: 'github.com/o/r#3',
        sessionId: 's3',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        duplicateRuns += 1;
      },
    );
    expect(duplicate.status).toBe('deduplicated');
    if (duplicate.status === 'deduplicated') {
      expect(duplicate.location).toBe('running');
    }
    neverResolves.resolve();
    await duplicate.done;
    expect(duplicateRuns).toBe(0);

    // Re-enqueue #3 after #4 finishes; stale lease release from first #3 must NOT release successor #3.
    afterTimeout.resolve();
    await fourth.done;

    const successorDone = deferred();
    const successor = gate.enqueue(
      {
        prKey: 'github.com/o/r#3',
        sessionId: 's3',
        workspaceCwd: '/w',
        reason: 'head_change',
      },
      async () => {
        await successorDone.promise;
      },
    );
    expect(successor.status).toBe('started');
    staleLeaseRelease?.();
    expect(gate.getSnapshot().running.map((r) => r.prKey)).toEqual([
      'github.com/o/r#3',
    ]);
    // Wrong token is ignored; idempotent second release returns false.
    expect(gate.release('github.com/o/r#3', 'wrong-token')).toBe(false);
    if (successor.status === 'started') {
      expect(gate.release('github.com/o/r#3', successor.leaseToken)).toBe(true);
      expect(gate.release('github.com/o/r#3', successor.leaseToken)).toBe(
        false,
      );
    }
    successorDone.resolve();
    await successor.done;
  });

  it('keeps a per-prKey dedup fence after lease expiry until the orphaned runner settles', async () => {
    gate = new AutofixConcurrencyGate({
      maxConcurrentRounds: 1,
      leaseTimeoutMs: 10,
    });
    const held = deferred();
    let firstRuns = 0;
    const first = gate.enqueue(
      {
        prKey: 'github.com/o/r#21',
        sessionId: 's21',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        firstRuns += 1;
        await held.promise;
      },
    );
    expect(first.status).toBe('started');
    await new Promise((r) => setTimeout(r, 30));
    expect(gate.getSnapshot().running).toEqual([]);

    let duplicateRuns = 0;
    const duplicate = gate.enqueue(
      {
        prKey: 'github.com/o/r#21',
        sessionId: 's21',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        duplicateRuns += 1;
      },
    );
    expect(duplicate.status).toBe('deduplicated');
    if (duplicate.status === 'deduplicated') {
      expect(duplicate.location).toBe('running');
    }
    expect(duplicateRuns).toBe(0);

    // Slot accounting is separate: the freed slot starts another PR even while
    // the expired runner's per-prKey fence is still held.
    let otherRuns = 0;
    const other = gate.enqueue(
      {
        prKey: 'github.com/o/r#22',
        sessionId: 's22',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        otherRuns += 1;
      },
    );
    expect(other.status).toBe('started');
    await other.done;
    expect(otherRuns).toBe(1);

    held.resolve();
    await duplicate.done;
    let retryRuns = 0;
    const retry = gate.enqueue(
      {
        prKey: 'github.com/o/r#21',
        sessionId: 's21',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {
        retryRuns += 1;
      },
    );
    expect(retry.status).toBe('started');
    await retry.done;
    expect(retryRuns).toBe(1);
    expect(firstRuns).toBe(1);
  });

  it('resolves waiters on dispose and refuses new enqueues with status disposed', async () => {
    gate = new AutofixConcurrencyGate({ maxConcurrentRounds: 1 });
    gate.pause();
    const queued = gate.enqueue(
      {
        prKey: 'github.com/o/r#99',
        sessionId: 's99',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {},
    );
    expect(queued.status).toBe('queued');

    gate.dispose();
    await queued.done;
    expect(gate.getSnapshot().queued).toEqual([]);

    const afterDispose = gate.enqueue(
      {
        prKey: 'github.com/o/r#100',
        sessionId: 's100',
        workspaceCwd: '/w',
        reason: 'ci_failure',
      },
      async () => {},
    );
    expect(afterDispose.status).toBe('disposed');
  });
});
