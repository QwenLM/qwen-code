/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';
import { useManagedSession } from './use-managed-session';

const detail = (lastSequence: number, arch: string) =>
  makeManagedSessionSummary('s1', {
    lifecycleStatus: 'active',
    lastSequence,
    workerEnvironment: { platform: 'linux', arch },
  });
const event = (
  type: ManagedAgentSessionEvent['type'],
): ManagedAgentSessionEvent => ({
  id: 2,
  at: 2,
  sessionId: 's1',
  turnId: '',
  type,
});

describe('Managed Worker environment freshness', () => {
  let root: Root;
  let latest: ReturnType<typeof useManagedSession>;
  afterEach(() => act(() => root.unmount()));

  async function mount(
    events: ManagedAgentSessionEvent[],
    stream: ManagedAgentSessionEvent[] = [],
    sequence = 1,
    history?: 'items',
  ) {
    const getSession = vi.fn().mockResolvedValue(detail(sequence, 'old'));
    const getTranscript = vi.fn().mockResolvedValue({
      events,
      lastEventId: 2,
      history,
    });
    if (stream.length)
      getTranscript.mockResolvedValueOnce({ events: [], lastEventId: 1 });
    const provider = {
      getSession,
      getTranscript,
      async *subscribeEvents(_id: string, { signal }: { signal: AbortSignal }) {
        yield* stream.splice(0);
        await new Promise((resolve) =>
          signal.addEventListener('abort', resolve, { once: true }),
        );
      },
    } as unknown as ManagedAgentProvider;
    function Probe() {
      latest = useManagedSession(provider, 'client', 's1');
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(<Probe />));
    return getSession;
  }

  it('drops Worker facts at close and after a late ACTIVE response', async () => {
    const getSession = await mount([]);
    expect(latest.summary?.workerEnvironment?.arch).toBe('old');
    let finish!: () => void;
    getSession.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(detail(3, 'late'));
      }),
    );
    const pending = latest.refreshSummary();
    act(() => latest.markSessionClosed());
    expect.soft(latest.summary?.workerEnvironment).toBeUndefined();
    await act(async () => {
      finish();
      await pending;
    });
    expect(latest.summary?.lifecycleStatus).toBe('closed');
    expect(latest.summary?.workerEnvironment).toBeUndefined();
  });

  it('keeps facts when only a rename reports as context_changed', async () => {
    await mount([], [event('context_changed')]);
    expect(latest.summary?.workerEnvironment?.arch).toBe('old');
  });

  it.each([
    { ...event('context_changed'), data: { contextRevision: 2 } },
    event('runtime_released'),
  ])('rejects stale reads after %o', async (change) => {
    const getSession = await mount([], [change]);
    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.workerEnvironment).toBeUndefined();
    getSession.mockResolvedValue(detail(3, 'new'));
    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.workerEnvironment?.arch).toBe('new');
  });

  const invalidating = () => [
    { ...event('context_changed'), data: { contextRevision: 2 } },
    event('runtime_released'),
  ];

  it.each(invalidating())(
    'checks %o in the initial snapshot',
    async (change) => {
      const getSession = await mount([change]);
      expect(latest.summary?.workerEnvironment).toBeUndefined();
      getSession.mockResolvedValue(detail(2, 'new'));
      await act(async () => {
        await latest.refreshSummary();
      });
      expect(latest.summary?.workerEnvironment?.arch).toBe('new');
    },
  );

  it.each(invalidating())(
    'checks %o recovered by stream_gap',
    async (change) => {
      await mount([change], [event('stream_gap')]);
      expect(latest.events.map((e) => e.type)).toContain(change.type);
      expect(latest.summary?.workerEnvironment).toBeUndefined();
    },
  );

  it.each([false, true])(
    'refreshes stale Worker facts when items omit a context event (gap: %s)',
    async (gap) => {
      const getSession = await mount(
        [],
        gap ? [event('stream_gap')] : [],
        1,
        'items',
      );
      expect(latest.summary?.workerEnvironment).toBeUndefined();
      expect(getSession).toHaveBeenCalledTimes(gap ? 3 : 2);
      getSession.mockResolvedValue(detail(2, 'new'));
      await act(async () => {
        await latest.refreshSummary();
      });
      expect(latest.summary?.workerEnvironment?.arch).toBe('new');
    },
  );

  it('keeps Worker facts already covering the items snapshot', async () => {
    const getSession = await mount([], [], 2, 'items');
    expect(latest.summary?.workerEnvironment?.arch).toBe('old');
    expect(getSession).toHaveBeenCalledOnce();
  });

  it('does not restore facts on an inactive session even on a fresh read', async () => {
    const getSession = await mount([]);
    getSession.mockResolvedValue({
      ...detail(3, 'inactive'),
      recovery: { reasonCode: 'session_not_active' },
    });
    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.workerEnvironment).toBeUndefined();
  });

  it('uses context revision only if sequence is unavailable', async () => {
    const getSession = await mount([
      { ...event('context_changed'), data: { contextRevision: 3 } },
    ]);
    const workspace = { workspaceId: 'ws', contextRevision: 3 };
    getSession.mockResolvedValue({ ...detail(1, 'old'), workspace });
    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.workerEnvironment).toBeUndefined();
    getSession.mockResolvedValue({
      ...detail(1, 'new'),
      lastSequence: undefined,
      workspace,
    });
    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.workerEnvironment?.arch).toBe('new');
  });

  it('keeps a detail already covering historical events', async () => {
    await mount([event('context_changed')], [], 2);
    expect(latest.summary?.workerEnvironment?.arch).toBe('old');
  });
});
