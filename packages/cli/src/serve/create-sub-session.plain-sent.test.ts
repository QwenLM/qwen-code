/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher, MAX_OUTGOING_PER_CALLER } = await import(
  './create-sub-session.js'
);

describe('plain sent sub-session launches', () => {
  const WS = '/tmp/ws';

  it('lists a plain sent launch until its turn settles without reporting back', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    const res = await launcher.launch({
      prompt: 'research it',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')).toEqual([
        expect.objectContaining({
          id: res.sessionId,
          sessionId: res.sessionId,
          workspaceCwd: WS,
          label: 'research it',
          byPerson: false,
          status: 'completed',
        }),
      ]),
    );
    const signal = new AbortController().signal;
    const info = {
      callerSessionId: 'parent-1',
      taskIds: [res.sessionId],
      timeoutMs: 0,
    };
    const [row] = launcher.listOutgoing('parent-1');
    expect(row).not.toHaveProperty('result');
    const list = await launcher.queryOutgoing(
      { callerSessionId: 'parent-1' },
      signal,
    );
    expect(list).toMatchObject({
      tasks: [{ taskId: res.sessionId, status: 'completed' }],
      timedOut: false,
    });
    expect(list).not.toHaveProperty('tasks.0.result');
    await expect(launcher.queryOutgoing(info, signal)).resolves.toMatchObject({
      tasks: [{ taskId: res.sessionId, status: 'completed', result: 'done' }],
      timedOut: false,
    });
    await expect(
      launcher.queryOutgoing({ ...info, callerSessionId: 'other' }, signal),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: res.sessionId,
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    expect(fake.workspaceEvents).toEqual([
      { type: 'sub_session_task_changed', data: { sessionId: 'parent-1' } },
      { type: 'sub_session_task_changed', data: { sessionId: 'parent-1' } },
    ]);
    expect(fake.notifications).toEqual([]);
    launcher.stop();
  });

  it('shows a plain sent launch waiting on a person', async () => {
    const fake = makeFakeBridge({
      events: () => [
        { v: 1, type: 'permission_request', data: { requestId: 'p1' } },
      ],
      blockAfterEvents: true,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    await launcher.launch({
      prompt: 'research it',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'running',
        waitingForInput: true,
      }),
    );
    launcher.stop();
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'cancelled',
        waitingForInput: false,
      }),
    );
    expect(fake.notifications).toEqual([]);
  });

  it.each(['sent', 'first-turn'] as const)(
    'does not cache a partial %s response when the stream ends early',
    async (completion) => {
      const fake = makeFakeBridge({ events: () => [chunk('fragment')] });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
      });
      const callerSessionId = 'parent';
      const launch = await launcher.launch({
        prompt: 'work',
        completion,
        callerSessionId,
      });
      if (completion === 'first-turn') {
        expect(launch.result).toBe('fragment');
      }
      const snapshot = await launcher.queryOutgoing(
        { callerSessionId, taskIds: [launch.sessionId] },
        new AbortController().signal,
      );
      expect(snapshot).toMatchObject({
        tasks: [{ status: 'failed', resultUnavailable: true }],
      });
      expect(snapshot).not.toHaveProperty('tasks.0.result');
      launcher.stop();
    },
  );

  it('releases only the pending wait on abort and all remaining waits on stop', async () => {
    const fake = makeFakeBridge({ blockAfterEvents: true });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    vi.useFakeTimers();
    try {
      const callerSessionId = 'parent-1';
      const { sessionId } = await launcher.launch({
        callerSessionId,
        prompt: 'work',
        completion: 'sent',
      });
      const info = { callerSessionId, taskIds: [sessionId] };
      const abort = new AbortController();
      const signal = new AbortController().signal;
      const count = vi.getTimerCount();
      const one = launcher.queryOutgoing(info, abort.signal);
      const two = launcher.queryOutgoing(info, signal);
      expect(vi.getTimerCount()).toBe(count + 2);
      abort.abort();
      await expect(one).rejects.toMatchObject({ name: 'AbortError' });
      expect(vi.getTimerCount()).toBe(count + 1);
      await expect(
        launcher.queryOutgoing({ ...info, timeoutMs: 0 }, signal),
      ).resolves.toMatchObject({
        tasks: [{ status: 'running' }],
        timedOut: true,
      });
      launcher.stop();
      await expect(two).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      launcher.stop();
      vi.useRealTimers();
    }
  });

  it('bounds cached results per task and across callers', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('x'.repeat(9000)), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    const signal = new AbortController().signal;
    for (let i = 0; i <= 128; i++) {
      const callerSessionId = `parent-${i}`;
      const { sessionId } = await launcher.launch({
        callerSessionId,
        prompt: 'work',
        completion: 'sent',
      });
      const read = await launcher.queryOutgoing(
        { callerSessionId, taskIds: [sessionId] },
        signal,
      );
      expect(read).toMatchObject({
        tasks: [{ status: 'completed', result: 'x'.repeat(7999) + '…' }],
      });
    }
    expect(launcher.listOutgoing('parent-0')).toHaveLength(1);
    // List still exposes metadata even after the 128-entry result cache evicts text.
    await expect(
      launcher.queryOutgoing({ callerSessionId: 'parent-0' }, signal),
    ).resolves.toMatchObject({
      tasks: [{ taskId: 'sub-1', status: 'completed' }],
      timedOut: false,
    });
    // Wait preserves truthful status and marks the evicted text unavailable.
    const evicted = await launcher.queryOutgoing(
      { callerSessionId: 'parent-0', taskIds: ['sub-1'] },
      signal,
    );
    expect(evicted).toMatchObject({
      tasks: [
        { taskId: 'sub-1', status: 'completed', resultUnavailable: true },
      ],
      timedOut: false,
    });
    expect(evicted).not.toHaveProperty('tasks.0.result');

    // Outgoing-list eviction past MAX_OUTGOING_PER_CALLER reports unavailable.
    for (let i = 0; i < MAX_OUTGOING_PER_CALLER; i++) {
      const { sessionId } = await launcher.launch({
        callerSessionId: 'parent-0',
        prompt: `trim-${i}`,
        completion: 'sent',
      });
      await launcher.queryOutgoing(
        { callerSessionId: 'parent-0', taskIds: [sessionId] },
        signal,
      );
    }
    await expect(
      launcher.queryOutgoing(
        { callerSessionId: 'parent-0', taskIds: ['sub-1'] },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: 'sub-1',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    launcher.stop();
  });

  it('does not let failed tasks without result text evict cached results', async () => {
    let fail = false;
    const fake = makeFakeBridge({
      events: (pid) =>
        fail ? [chunk('partial')] : [chunk('keep-me'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    const signal = new AbortController().signal;
    const { sessionId } = await launcher.launch({
      callerSessionId: 'keeper',
      prompt: 'good',
      completion: 'sent',
    });
    await launcher.queryOutgoing(
      { callerSessionId: 'keeper', taskIds: [sessionId] },
      signal,
    );
    fail = true;
    for (let i = 0; i < 130; i++) {
      const callerSessionId = `fail-${i}`;
      const failed = await launcher.launch({
        callerSessionId,
        prompt: 'bad',
        completion: 'sent',
      });
      await expect(
        launcher.queryOutgoing(
          { callerSessionId, taskIds: [failed.sessionId] },
          signal,
        ),
      ).resolves.toMatchObject({
        tasks: [{ status: 'failed', resultUnavailable: true }],
      });
    }
    await expect(
      launcher.queryOutgoing(
        { callerSessionId: 'keeper', taskIds: [sessionId] },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: sessionId, status: 'completed', result: 'keep-me' }],
    });
    launcher.stop();
  });

  it('keeps a just-settled result readable when running rows overflow the list', async () => {
    // Held `/send` rows stay listed and running, so the list exceeds
    // MAX_OUTGOING_PER_CALLER while this sent row is its only settled entry —
    // the one a trim would otherwise evict before any waiter re-snapshots.
    const opts: {
      blockAfterEvents: boolean;
      events: (pid: string) => Array<ReturnType<typeof chunk>>;
    } = { blockAfterEvents: true, events: () => [] };
    const fake = makeFakeBridge(opts);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 2,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 2,
    });
    await Promise.all(
      Array.from({ length: MAX_OUTGOING_PER_CALLER }, (_, i) =>
        launcher.launchForPerson({
          prompt: `person ${i}`,
          callerSessionId: 'parent-1',
        }),
      ),
    );
    opts.blockAfterEvents = false;
    opts.events = (pid) => [chunk('the answer'), turnComplete(pid)];
    const sent = await launcher.launch({
      prompt: 'model work',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    const signal = new AbortController().signal;
    await expect(
      launcher.queryOutgoing(
        { callerSessionId: 'parent-1', taskIds: [sent.sessionId] },
        signal,
      ),
    ).resolves.toMatchObject({
      timedOut: false,
      tasks: [
        {
          taskId: sent.sessionId,
          status: 'completed',
          result: 'the answer',
        },
      ],
    });
    launcher.stop();
  });

  // 18 held `/send` rows + a completed A + a running B fill the list to the
  // cap. A later launch's started() trims without `keep`, so A is the only
  // row it can evict.
  async function fillListToCap() {
    const opts: {
      blockAfterEvents: boolean;
      events: (pid: string) => Array<ReturnType<typeof chunk>>;
    } = { blockAfterEvents: true, events: () => [] };
    const fake = makeFakeBridge(opts);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 4,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 4,
    });
    const callerSessionId = 'parent-1';
    await Promise.all(
      Array.from({ length: MAX_OUTGOING_PER_CALLER - 2 }, (_, i) =>
        launcher.launchForPerson({ prompt: `person ${i}`, callerSessionId }),
      ),
    );
    opts.blockAfterEvents = false;
    opts.events = (pid) => [chunk('answer-A'), turnComplete(pid)];
    const a = await launcher.launch({
      prompt: 'A',
      completion: 'sent',
      callerSessionId,
    });
    const signal = new AbortController().signal;
    await vi.waitFor(async () =>
      expect(
        await launcher.queryOutgoing(
          { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
          signal,
        ),
      ).toMatchObject({ tasks: [{ status: 'completed', result: 'answer-A' }] }),
    );
    opts.blockAfterEvents = true;
    opts.events = () => [];
    const b = await launcher.launch({
      prompt: 'B',
      completion: 'sent',
      callerSessionId,
    });
    return { launcher, callerSessionId, a, b, signal };
  }

  it('keeps every result a parked wait still needs across another launch', async () => {
    const { launcher, callerSessionId, a, b, signal } = await fillListToCap();
    const parked = new AbortController();
    const waiting = launcher.queryOutgoing(
      {
        callerSessionId,
        taskIds: [a.sessionId, b.sessionId],
        timeoutMs: 30000,
      },
      parked.signal,
    );
    // Another launch pushes the list past the cap while the wait is parked.
    // Its started() trims without `keep`, so A survives only because the
    // parked wait pinned it.
    await launcher.launchForPerson({ prompt: 'one more', callerSessionId });
    expect(launcher.listOutgoing(callerSessionId).length).toBeGreaterThan(
      MAX_OUTGOING_PER_CALLER,
    );
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: a.sessionId, status: 'completed', result: 'answer-A' }],
    });
    // Releasing the wait lifts the pin, so A becomes trimmable again — and the
    // release itself runs the trim the pin deferred, with no launch in between.
    parked.abort();
    await expect(waiting).rejects.toBeDefined();
    expect(launcher.listOutgoing(callerSessionId)).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    await launcher.launchForPerson({ prompt: 'another', callerSessionId });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: a.sessionId,
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    launcher.stop();
  });

  it('keeps a row pinned while another concurrent wait still needs it', async () => {
    const { launcher, callerSessionId, a, b, signal } = await fillListToCap();
    const info = {
      callerSessionId,
      taskIds: [a.sessionId, b.sessionId],
      timeoutMs: 30000,
    };
    const first = new AbortController();
    const second = new AbortController();
    const waiting1 = launcher.queryOutgoing(info, first.signal);
    const waiting2 = launcher.queryOutgoing(info, second.signal);
    await launcher.launchForPerson({ prompt: 'one more', callerSessionId });
    first.abort();
    await expect(waiting1).rejects.toBeDefined();
    // One wait released its reference; the other still holds it, so this trim
    // must not evict A. The caller's active-launch cap allows two extra
    // launches on top of the full list, which is exactly what this needs.
    await launcher.launchForPerson({ prompt: 'another', callerSessionId });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: a.sessionId, status: 'completed', result: 'answer-A' }],
    });
    second.abort();
    await expect(waiting2).rejects.toBeDefined();
    launcher.stop();
  });

  it('releases the pin when a parked wait times out', async () => {
    const { launcher, callerSessionId, a, b, signal } = await fillListToCap();
    // B never settles, so the wait ends on its timer rather than a change.
    const waiting = launcher.queryOutgoing(
      {
        callerSessionId,
        taskIds: [a.sessionId, b.sessionId],
        timeoutMs: 2000,
      },
      signal,
    );
    // Push the list one row past the cap while the wait is parked, so the
    // release trim has something to evict. The reply must still carry A's
    // result: the timeout snapshots before it cleans up.
    await launcher.launchForPerson({ prompt: 'one more', callerSessionId });
    expect(launcher.listOutgoing(callerSessionId).length).toBeGreaterThan(
      MAX_OUTGOING_PER_CALLER,
    );
    const ended = await waiting;
    expect(ended['timedOut']).toBe(true);
    expect(ended['tasks']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: a.sessionId,
          status: 'completed',
          result: 'answer-A',
        }),
      ]),
    );
    expect(launcher.listOutgoing(callerSessionId)).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: a.sessionId,
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    launcher.stop();
  });

  it('trims a caller list once its own pins are gone, even if another caller is parked', async () => {
    const { launcher, callerSessionId, a, b, signal } = await fillListToCap();
    // Another caller parks a wait on its own running row. `pinned` is
    // launcher-wide, so gating the deferred trim on its total would let this
    // unrelated wait suppress the trim of the first caller's list.
    const other = await launcher.launch({
      prompt: 'other caller',
      completion: 'sent',
      callerSessionId: 'parent-2',
    });
    const otherParked = new AbortController();
    const otherWaiting = launcher.queryOutgoing(
      {
        callerSessionId: 'parent-2',
        taskIds: [other.sessionId],
        timeoutMs: 30000,
      },
      otherParked.signal,
    );
    const parked = new AbortController();
    const waiting = launcher.queryOutgoing(
      {
        callerSessionId,
        taskIds: [a.sessionId, b.sessionId],
        timeoutMs: 30000,
      },
      parked.signal,
    );
    await launcher.launchForPerson({ prompt: 'one more', callerSessionId });
    expect(launcher.listOutgoing(callerSessionId).length).toBeGreaterThan(
      MAX_OUTGOING_PER_CALLER,
    );
    parked.abort();
    await expect(waiting).rejects.toBeDefined();
    expect(launcher.listOutgoing(callerSessionId)).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    // The other caller's row is still pinned and still readable.
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'parent-2',
          taskIds: [other.sessionId],
          timeoutMs: 0,
        },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: other.sessionId, status: 'running' }],
    });
    otherParked.abort();
    await expect(otherWaiting).rejects.toBeDefined();
    launcher.stop();
  });

  it('does not pin a person-initiated row a parked wait names', async () => {
    // `byPerson` rows are never visible, so the pin filter must exclude them
    // even when the wait names one: otherwise a row the snapshot cannot show
    // would be unevictable for the whole parked wait.
    const opts: {
      blockAfterEvents: boolean;
      events: (pid: string) => Array<ReturnType<typeof chunk>>;
    } = { blockAfterEvents: true, events: () => [] };
    const fake = makeFakeBridge(opts);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 4,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 4,
    });
    const callerSessionId = 'parent-1';
    for (let i = 0; i < MAX_OUTGOING_PER_CALLER - 3; i++) {
      await launcher.launchForPerson({
        prompt: `person ${i}`,
        callerSessionId,
      });
    }
    opts.blockAfterEvents = false;
    opts.events = (pid) => [chunk('answer-A'), turnComplete(pid)];
    const a = await launcher.launch({
      prompt: 'A',
      completion: 'sent',
      callerSessionId,
    });
    const person = await launcher.launchForPerson({
      prompt: 'person settles',
      callerSessionId,
    });
    opts.blockAfterEvents = true;
    opts.events = () => [];
    const b = await launcher.launch({
      prompt: 'B',
      completion: 'sent',
      callerSessionId,
    });
    const signal = new AbortController().signal;
    await vi.waitFor(async () =>
      expect(
        await launcher.queryOutgoing(
          {
            callerSessionId,
            taskIds: [a.sessionId, person.sessionId],
            timeoutMs: 0,
          },
          signal,
        ),
      ).toMatchObject({
        tasks: [
          { taskId: a.sessionId, status: 'completed' },
          { taskId: person.sessionId, status: 'unavailable' },
        ],
      }),
    );
    const parked = new AbortController();
    const waiting = launcher.queryOutgoing(
      {
        callerSessionId,
        taskIds: [a.sessionId, person.sessionId, b.sessionId],
        timeoutMs: 30000,
      },
      parked.signal,
    );
    await launcher.launchForPerson({ prompt: 'one more', callerSessionId });
    const rows = launcher.listOutgoing(callerSessionId);
    expect(rows.some((r) => r.id === person.sessionId)).toBe(false);
    expect(rows.some((r) => r.id === a.sessionId)).toBe(true);
    expect(rows).toHaveLength(MAX_OUTGOING_PER_CALLER);
    parked.abort();
    await expect(waiting).rejects.toBeDefined();
    launcher.stop();
  });

  it('trims a released row while a sibling wait pins a different one', async () => {
    // trimOutgoing skips pinned rows one by one, so a wait still holding C
    // must not keep the row the first wait just released over the cap.
    const opts: {
      blockAfterEvents: boolean;
      events: (pid: string) => Array<ReturnType<typeof chunk>>;
    } = { blockAfterEvents: true, events: () => [] };
    const fake = makeFakeBridge(opts);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 4,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 4,
    });
    const callerSessionId = 'parent-1';
    await Promise.all(
      Array.from({ length: MAX_OUTGOING_PER_CALLER - 3 }, (_, i) =>
        launcher.launchForPerson({ prompt: `person ${i}`, callerSessionId }),
      ),
    );
    opts.blockAfterEvents = false;
    opts.events = (pid) => [chunk('answer-A'), turnComplete(pid)];
    const a = await launcher.launch({
      prompt: 'A',
      completion: 'sent',
      callerSessionId,
    });
    opts.events = (pid) => [chunk('answer-C'), turnComplete(pid)];
    const c = await launcher.launch({
      prompt: 'C',
      completion: 'sent',
      callerSessionId,
    });
    const signal = new AbortController().signal;
    await vi.waitFor(async () =>
      expect(
        await launcher.queryOutgoing(
          {
            callerSessionId,
            taskIds: [a.sessionId, c.sessionId],
            timeoutMs: 0,
          },
          signal,
        ),
      ).toMatchObject({
        tasks: [
          { status: 'completed', result: 'answer-A' },
          { status: 'completed', result: 'answer-C' },
        ],
      }),
    );
    opts.blockAfterEvents = true;
    opts.events = () => [];
    const b = await launcher.launch({
      prompt: 'B',
      completion: 'sent',
      callerSessionId,
    });
    const first = new AbortController();
    const second = new AbortController();
    const waiting1 = launcher.queryOutgoing(
      {
        callerSessionId,
        taskIds: [a.sessionId, b.sessionId],
        timeoutMs: 30000,
      },
      first.signal,
    );
    const waiting2 = launcher.queryOutgoing(
      {
        callerSessionId,
        taskIds: [c.sessionId, b.sessionId],
        timeoutMs: 30000,
      },
      second.signal,
    );
    await launcher.launchForPerson({ prompt: 'one more', callerSessionId });
    expect(launcher.listOutgoing(callerSessionId)).toHaveLength(
      MAX_OUTGOING_PER_CALLER + 1,
    );
    first.abort();
    await expect(waiting1).rejects.toBeDefined();
    expect(launcher.listOutgoing(callerSessionId)).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    // A is the row that went, not the sibling wait's C.
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: a.sessionId,
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [c.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: c.sessionId, status: 'completed', result: 'answer-C' }],
    });
    second.abort();
    await expect(waiting2).rejects.toBeDefined();
    launcher.stop();
  });

  it('does not pin rows whose duplicated id reads as unavailable', async () => {
    // Records are keyed by identity because two targets can issue the same
    // id. The snapshot reports such an id as unavailable, so pinning both
    // records would hold rows no wait can read for the whole park.
    const opts: {
      blockAfterEvents: boolean;
      events: (pid: string) => Array<ReturnType<typeof chunk>>;
    } = { blockAfterEvents: true, events: () => [] };
    const fake = makeFakeBridge(opts);
    const spawnOrAttach = fake.bridge.spawnOrAttach.bind(fake.bridge);
    let duplicateId: string | undefined;
    fake.bridge.spawnOrAttach = async (req) => {
      const spawned = await spawnOrAttach(req);
      return duplicateId ? { ...spawned, sessionId: duplicateId } : spawned;
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 4,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 4,
    });
    const callerSessionId = 'parent-1';
    await Promise.all(
      Array.from({ length: MAX_OUTGOING_PER_CALLER - 3 }, (_, i) =>
        launcher.launchForPerson({ prompt: `person ${i}`, callerSessionId }),
      ),
    );
    opts.blockAfterEvents = false;
    opts.events = (pid) => [chunk('answer-A'), turnComplete(pid)];
    const a = await launcher.launch({
      prompt: 'A',
      completion: 'sent',
      callerSessionId,
    });
    const signal = new AbortController().signal;
    await vi.waitFor(async () =>
      expect(
        await launcher.queryOutgoing(
          { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
          signal,
        ),
      ).toMatchObject({ tasks: [{ status: 'completed', result: 'answer-A' }] }),
    );
    opts.blockAfterEvents = true;
    opts.events = () => [];
    duplicateId = a.sessionId;
    const twin = await launcher.launch({
      prompt: 'twin',
      completion: 'sent',
      callerSessionId,
    });
    expect(twin.sessionId).toBe(a.sessionId);
    duplicateId = undefined;
    const b = await launcher.launch({
      prompt: 'B',
      completion: 'sent',
      callerSessionId,
    });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [a.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: a.sessionId,
          status: 'unavailable',
          unavailableReason: 'ambiguous',
        },
      ],
      timedOut: false,
    });
    const parked = new AbortController();
    const waiting = launcher.queryOutgoing(
      {
        callerSessionId,
        taskIds: [a.sessionId, b.sessionId],
        timeoutMs: 30000,
      },
      parked.signal,
    );
    await launcher.launchForPerson({ prompt: 'one more', callerSessionId });
    // The settled twin is evictable: the wait can never read either record.
    expect(launcher.listOutgoing(callerSessionId)).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    expect(
      launcher
        .listOutgoing(callerSessionId)
        .filter((row) => row.id === a.sessionId)
        .map((row) => row.status),
    ).toEqual(['running']);
    parked.abort();
    await expect(waiting).rejects.toBeDefined();
    expect(launcher.listOutgoing(callerSessionId)).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    launcher.stop();
  });

  it('does not list a scheduled-task run', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    await launcher.launch({
      prompt: 'run the task',
      completion: 'sent',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      callerSessionId: 'parent-1',
    });
    expect(launcher.listOutgoing('parent-1')).toEqual([]);
    expect(fake.workspaceEvents).toEqual([]);
    launcher.stop();
  });

  it('counts plain sent records with first-turn ones and runs past their cap unlisted', async () => {
    const fake = makeFakeBridge({ blockAfterEvents: true });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 10,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 2,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 2,
    });
    await Promise.all(
      Array.from({ length: MAX_OUTGOING_PER_CALLER }, (_, i) =>
        launcher.launch({
          prompt: `work ${i}`,
          completion: 'first-turn',
          callerSessionId: 'parent-1',
        }),
      ),
    );
    const plain = await launcher.launch({
      prompt: 'plain',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    expect(launcher.listOutgoing('parent-1')).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    expect(
      launcher.listOutgoing('parent-1').some((t) => t.id === plain.sessionId),
    ).toBe(false);
    const sent = await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      prompt: 'one more',
    });
    expect(launcher.listOutgoing('parent-1').at(-1)).toMatchObject({
      id: sent.sessionId,
      status: 'running',
    });
    expect(fake.spawns).toHaveLength(MAX_OUTGOING_PER_CALLER + 2);
    launcher.stop();
  });
});
