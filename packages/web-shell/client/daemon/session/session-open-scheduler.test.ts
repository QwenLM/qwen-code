/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionActions } from './types.js';
import {
  createSessionOpenScheduler,
  wrapSessionActionsForOpenScheduling,
} from './session-open-scheduler.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStubActions() {
  const listSources = vi.fn(async () => ({ revision: 1, sources: [] }));
  const getTasks = vi.fn(async () => ({
    v: 1 as const,
    sessionId: 's1',
    tasks: [],
  }));
  const listAttachments = vi.fn(async () => []);
  const getPendingPrompts = vi.fn(async () => ({ pendingPrompts: [] }));
  const getMidTurnMessages = vi.fn(async () => ({
    v: 1 as const,
    sessionId: 's1',
    messages: [],
  }));
  const sendPrompt = vi.fn(async () => {});
  const base = {
    listSources,
    getTasks,
    listAttachments,
    getPendingPrompts,
    getMidTurnMessages,
    sendPrompt,
  } as unknown as DaemonSessionActions;
  return {
    base,
    listSources,
    getTasks,
    listAttachments,
    getPendingPrompts,
    getMidTurnMessages,
    sendPrompt,
  };
}

describe('createSessionOpenScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('holds Tier-1 and Tier-2 auxiliary reads until core transcript completes, then releases immediately', async () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const scheduler = createSessionOpenScheduler({
      coreGateTimeoutMs: 150,
      openWindowMs: 400,
      maxConcurrentAuxiliary: 2,
    });
    const sessionA = { id: 'a' };
    const order: string[] = [];

    scheduler.beginOpen(sessionA, { waitForCoreTranscript: true });

    const tier1 = scheduler.runAfterCoreGate(
      sessionA,
      async () => {
        order.push('tier1');
        return 'meta';
      },
      undefined,
    );
    scheduler.runAfterCoreGateVoid(sessionA, () => order.push('goal'));
    const tier2 = scheduler.scheduleAuxiliary(sessionA, async () => {
      order.push('tier2');
      return 'aux';
    });

    // Even after paint frame fires, core transcript gate still holds both tiers.
    rafQueue.shift()?.(16);
    await Promise.resolve();
    expect(order).toEqual([]);

    // Core transcript finishes -> releases Tier-1 and Tier-2 immediately.
    order.push('transcript-done');
    scheduler.endCoreTranscript(sessionA);

    await expect(tier1).resolves.toBe('meta');
    await expect(tier2).resolves.toBe('aux');
    expect(order).toEqual(['transcript-done', 'tier1', 'goal', 'tier2']);
  });

  it('releases the core gate automatically at coreGateTimeoutMs so a slow transcript never starves metadata', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(16), 16),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const scheduler = createSessionOpenScheduler({
      coreGateTimeoutMs: 100,
      openWindowMs: 400,
    });
    const sessionA = { id: 'a' };
    const ran = vi.fn(async () => 'ok');

    scheduler.beginOpen(sessionA, { waitForCoreTranscript: true });
    const p = scheduler.runAfterCoreGate(sessionA, ran, undefined);

    await vi.advanceTimersByTimeAsync(99);
    expect(ran).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe('ok');
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('runs Tier-1 synchronously with zero delay when no core transcript is pending', async () => {
    const scheduler = createSessionOpenScheduler();
    const sessionA = { id: 'a' };
    scheduler.beginOpen(sessionA, { waitForCoreTranscript: false });

    const calls: string[] = [];
    const p = scheduler.runAfterCoreGate(
      sessionA,
      () => {
        calls.push('sync-start');
        return Promise.resolve('done');
      },
      undefined,
    );
    scheduler.runAfterCoreGateVoid(sessionA, () => calls.push('sync-goal'));

    // Invoked synchronously on the same tick (zero extra microtask hops).
    expect(calls).toEqual(['sync-start', 'sync-goal']);
    await expect(p).resolves.toBe('done');
  });

  it('staggers Tier-2 auxiliary reads behind paint yield with bounded concurrency and enters steady state afterward', async () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const scheduler = createSessionOpenScheduler({
      openWindowMs: 300,
      maxConcurrentAuxiliary: 2,
    });
    const sessionA = { id: 'a' };
    scheduler.beginOpen(sessionA, { waitForCoreTranscript: false });

    const gates = Array.from({ length: 5 }, () => deferred<number>());
    let inFlight = 0;
    let maxObservedConcurrency = 0;
    const started: number[] = [];

    const promises = gates.map((gate, index) =>
      scheduler.scheduleAuxiliary(sessionA, () => {
        started.push(index);
        inFlight += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
        return gate.promise.finally(() => {
          inFlight -= 1;
        });
      }),
    );

    // Nothing starts before the 1-frame paint yield.
    expect(started).toEqual([]);

    // Paint yield fires -> only 2 start concurrently.
    rafQueue.shift()?.(16);
    expect(started).toEqual([0, 1]);
    expect(maxObservedConcurrency).toBe(2);

    // Pause remaining queue items if underfill transcript starts mid-drain!
    scheduler.beginCoreTranscript(sessionA);
    gates[0]!.resolve(0);
    await promises[0];
    expect(started).toEqual([0, 1]);

    // End core transcript -> slot opens for task 2.
    scheduler.endCoreTranscript(sessionA);
    expect(started).toEqual([0, 1, 2]);
    expect(maxObservedConcurrency).toBe(2);

    gates[1]!.reject(new Error('boom'));
    gates[2]!.resolve(2);
    await expect(promises[1]).rejects.toThrow('boom');
    await expect(promises[2]).resolves.toBe(2);
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(maxObservedConcurrency).toBe(2);

    gates[3]!.resolve(3);
    gates[4]!.resolve(4);
    await expect(promises[3]).resolves.toBe(3);
    await expect(promises[4]).resolves.toBe(4);

    // After openWindowMs elapses, scheduler enters steady state: immediate execution.
    await vi.advanceTimersByTimeAsync(300);
    expect(scheduler.getState().phase).toBe('steady');
    let steadyRanSync = false;
    await scheduler.scheduleAuxiliary(sessionA, async () => {
      steadyRanSync = true;
      return 'immediate';
    });
    expect(steadyRanSync).toBe(true);
  });

  it('cancels queued Tier-1 and Tier-2 tasks immediately on session switch, cancelAll, and AbortSignal', async () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const scheduler = createSessionOpenScheduler();
    const sessionA = { id: 'a' };
    const sessionB = { id: 'b' };

    scheduler.beginOpen(sessionA, { waitForCoreTranscript: true });
    const tier1Spy = vi.fn(async () => 'never');
    const goalSpy = vi.fn();
    const auxSpy = vi.fn(async () => 'never');
    const abortedSpy = vi.fn(async () => 'never');
    const ac = new AbortController();

    const tier1P = scheduler.runAfterCoreGate(sessionA, tier1Spy, undefined);
    scheduler.runAfterCoreGateVoid(sessionA, goalSpy);
    const auxP = scheduler.scheduleAuxiliary(sessionA, auxSpy);
    const abortedP = scheduler.scheduleAuxiliary(sessionA, abortedSpy, {
      signal: ac.signal,
      onCancel: () => 'aborted-fallback',
    });

    // Individual AbortSignal cancels only that queued item.
    ac.abort();
    await expect(abortedP).resolves.toBe('aborted-fallback');
    expect(abortedSpy).not.toHaveBeenCalled();

    // Switching to session B cancels session A's remaining queued tasks.
    scheduler.beginOpen(sessionB, { waitForCoreTranscript: false });
    await expect(tier1P).resolves.toBeUndefined();
    await expect(auxP).rejects.toMatchObject({ name: 'AbortError' });
    expect(tier1Spy).not.toHaveBeenCalled();
    expect(goalSpy).not.toHaveBeenCalled();
    expect(auxSpy).not.toHaveBeenCalled();

    // Unmount cancelAll cancels session B's queued tasks too.
    const auxBSpy = vi.fn(async () => 'never-b');
    const auxBP = scheduler.scheduleAuxiliary(sessionB, auxBSpy);
    scheduler.cancelAll();
    await expect(auxBP).rejects.toMatchObject({ name: 'AbortError' });
    expect(auxBSpy).not.toHaveBeenCalled();
  });

  it('wraps session actions so silent background reads yield while user interactions and active-turn recovery bypass', async () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const scheduler = createSessionOpenScheduler();
    const sessionA = { id: 'a' };
    let activePrompt = false;
    const stubs = createStubActions();
    const wrapped = wrapSessionActionsForOpenScheduling(
      stubs.base,
      scheduler,
      () => ({ session: sessionA, sessionId: 's1', activePrompt }),
    );

    scheduler.beginOpen(sessionA, { waitForCoreTranscript: false });

    // Background silent reads queue behind paint yield.
    const sourcesP = wrapped.listSources();
    const silentTasksP = wrapped.getTasks({ silent: true });
    const attachmentsP = wrapped.listAttachments();
    const pendingIdleP = wrapped.getPendingPrompts({ sessionId: 's1' });
    const midTurnIdleP = wrapped.getMidTurnMessages();
    expect(stubs.listSources).not.toHaveBeenCalled();
    expect(stubs.getTasks).not.toHaveBeenCalled();
    expect(stubs.listAttachments).not.toHaveBeenCalled();
    expect(stubs.getPendingPrompts).not.toHaveBeenCalled();
    expect(stubs.getMidTurnMessages).not.toHaveBeenCalled();

    // Explicit user-driven getTasks (non-silent) bypasses immediately.
    await wrapped.getTasks();
    expect(stubs.getTasks).toHaveBeenCalledTimes(1);

    // Mismatched sessionId on getPendingPrompts bypasses immediately so caller sees rejection synchronously.
    stubs.getPendingPrompts.mockRejectedValueOnce(
      new Error('Session changed before pending prompts refresh'),
    );
    await expect(
      wrapped.getPendingPrompts({ sessionId: 'stale-session' }),
    ).rejects.toThrow('Session changed before pending prompts refresh');

    // Active prompt recovery bypasses getPendingPrompts & getMidTurnMessages immediately!
    activePrompt = true;
    await wrapped.getPendingPrompts({ sessionId: 's1' });
    await wrapped.getMidTurnMessages();
    expect(stubs.getPendingPrompts).toHaveBeenCalledTimes(2);
    expect(stubs.getMidTurnMessages).toHaveBeenCalledTimes(1);

    // Switching away cancels the still-queued idle reads; getMidTurnMessages resolves undefined.
    scheduler.cancelOwner(sessionA);
    await expect(sourcesP).rejects.toMatchObject({ name: 'AbortError' });
    await expect(silentTasksP).rejects.toMatchObject({ name: 'AbortError' });
    await expect(attachmentsP).rejects.toMatchObject({ name: 'AbortError' });
    await expect(pendingIdleP).rejects.toMatchObject({ name: 'AbortError' });
    await expect(midTurnIdleP).resolves.toBeUndefined();
    expect(stubs.listSources).not.toHaveBeenCalled();
    expect(stubs.listAttachments).not.toHaveBeenCalled();
  });
});
