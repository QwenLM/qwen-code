// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupReact } from '../../test/reactHarness';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';
import { useManagedGitHubPrs } from './use-managed-github-prs';
import { useManagedSession } from './use-managed-session';

const openPr = {
  number: 42,
  url: 'https://github.com/fixture/sample/pull/42',
  state: 'open' as const,
};
const mergedPr = { ...openPr, state: 'merged' as const };
const secondPr = {
  number: 73,
  url: 'https://github.com/fixture/sample/pull/73',
  state: 'open' as const,
};

function makeIdleStream() {
  return async function* (_id: string, opts: { signal: AbortSignal }) {
    await new Promise<void>((done) => {
      if (opts.signal.aborted) {
        done();
        return;
      }
      opts.signal.addEventListener('abort', () => done(), { once: true });
    });
    yield* [] as ManagedAgentSessionEvent[];
  };
}

function makeProvider(
  overrides: Partial<ManagedAgentProvider> & {
    getSession: ManagedAgentProvider['getSession'];
  },
): ManagedAgentProvider {
  return {
    storageKey: 'g3-session-prs',
    getTranscript: vi.fn().mockResolvedValue(makeManagedSessionTranscript()),
    subscribeEvents: makeIdleStream(),
    ...overrides,
  } as unknown as ManagedAgentProvider;
}

describe('useManagedSession applyPrs', () => {
  let root: Root | undefined;
  let latest: ReturnType<typeof useManagedSession> | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    cleanup();
    cleanupReact();
    vi.restoreAllMocks();
  });

  function Probe({ provider }: { provider: ManagedAgentProvider }) {
    latest = useManagedSession(provider, 'client-1', 'session-1');
    return null;
  }

  it('applies PR updates to the selected summary only', async () => {
    const provider = makeProvider({
      getSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        title: 'Original',
        prs: [],
      }),
    });
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    const prs = [
      {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        state: 'open' as const,
      },
    ];
    act(() => latest!.applyPrs('session-1', prs));
    expect(latest!.summary?.prs).toEqual(prs);
    act(() =>
      latest!.applyPrs('another-session', [
        {
          number: 43,
          url: 'https://github.com/org/repo/pull/43',
          state: 'open' as const,
        },
      ]),
    );
    expect(latest!.summary?.prs).toEqual(prs);
  });

  for (const workspaceId of ['local', 'pw_1234567890abcdef']) {
    for (const op of ['unbind', 'bind', 'refresh'] as const) {
      it(`keeps ${op} PR result over an earlier summary GET (${workspaceId})`, async () => {
        const sessionId = 's1';
        const initial = makeManagedSessionSummary(sessionId, {
          workspace: { workspaceId, cwdRelative: '.' },
          prs: [openPr],
        });
        const updated =
          op === 'unbind'
            ? []
            : op === 'bind'
              ? [openPr, secondPr]
              : [mergedPr];
        const staleRead = Promise.withResolvers<ManagedAgentSessionSummary>();
        const mutation = vi.fn().mockResolvedValue({ sessionId, prs: updated });
        const getSession = vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockReturnValueOnce(staleRead.promise)
          .mockResolvedValue({
            ...initial,
            title: 'Authoritative refresh',
            prs: [secondPr],
          });
        const provider = makeProvider({
          getSession,
          githubPrs: {
            bindSessionPr: mutation,
            unbindSessionPr: mutation,
            refreshSessionPrs: mutation,
          } as unknown as ManagedAgentProvider['githubPrs'],
        });
        const { result } = renderHook(() => {
          const detail = useManagedSession(provider, 'client-1', sessionId);
          const [rows, setSessions] = useState([initial]);
          const [revision, setListRevision] = useState(0);
          const prs = useManagedGitHubPrs({
            provider,
            interactive: true,
            clientId: 'client-1',
            t: (key) => key,
            setSessions,
            setListRevision,
            applyOpenSessionPrs: detail.applyPrs,
          });
          return { detail, prs, rows, revision };
        });

        await act(async () => {});
        expect(result.current.detail.summary?.prs).toEqual([openPr]);
        expect(getSession).toHaveBeenCalledTimes(1);

        const earlierRefresh = result.current.detail.refreshSummary();
        expect(getSession).toHaveBeenCalledTimes(2);

        if (op === 'refresh') {
          await act(async () =>
            result.current.prs.sessionActions(initial).onRefreshPrs!(),
          );
        } else {
          act(() => result.current.prs.sessionActions(initial).onBindPr!());
          await act(async () =>
            op === 'unbind'
              ? result.current.prs.unbind(openPr)
              : result.current.prs.bind(secondPr),
          );
        }

        expect(result.current.detail.summary?.prs ?? []).toEqual(updated);
        expect(result.current.rows[0]?.prs ?? []).toEqual(updated);
        expect(result.current.revision).toBe(1);

        await act(async () => {
          staleRead.resolve({
            ...initial,
            title: 'Other fields are fresh',
            prs: [openPr],
          });
          await earlierRefresh;
        });

        expect(result.current.detail.summary?.prs ?? []).toEqual(updated);
        expect(result.current.detail.summary?.title).toBe(
          'Other fields are fresh',
        );

        await act(async () => {
          await result.current.detail.refreshSummary();
        });
        expect(result.current.detail.summary?.prs).toEqual([secondPr]);
        expect(result.current.detail.summary?.title).toBe(
          'Authoritative refresh',
        );
        expect(mutation).toHaveBeenCalledTimes(1);
        expect(getSession).toHaveBeenCalledTimes(3);
      });
    }
  }

  it('keeps confirmed PRs when an event-driven refresh resolves late, while later automatic refreshes update PRs', async () => {
    const sessionId = 's1';
    const initial = makeManagedSessionSummary(sessionId, {
      phase: 'running',
      prs: [openPr],
    });
    const firstAutoRead = Promise.withResolvers<ManagedAgentSessionSummary>();
    const secondAutoRead = Promise.withResolvers<ManagedAgentSessionSummary>();
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(firstAutoRead.promise)
      .mockReturnValueOnce(secondAutoRead.promise);
    const firstEvent = Promise.withResolvers<void>();
    const secondEvent = Promise.withResolvers<void>();
    const provider = makeProvider({
      getSession,
      async *subscribeEvents(_id, { signal }) {
        await firstEvent.promise;
        if (signal.aborted) return;
        yield {
          id: 1,
          type: 'context_changed',
          createdAt: 25,
          data: {},
        } as ManagedAgentSessionEvent;
        await secondEvent.promise;
        if (signal.aborted) return;
        yield {
          id: 2,
          type: 'context_changed',
          createdAt: 35,
          data: {},
        } as ManagedAgentSessionEvent;
        await new Promise<void>((done) =>
          signal.addEventListener('abort', () => done(), { once: true }),
        );
      },
    });

    const { result } = renderHook(() =>
      useManagedSession(provider, 'client-1', sessionId),
    );
    await act(async () => {});
    expect(getSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstEvent.resolve();
      await Promise.resolve();
    });
    expect(getSession).toHaveBeenCalledTimes(2);

    act(() => result.current.applyPrs(sessionId, []));
    expect(result.current.summary?.prs).toEqual([]);

    await act(async () => {
      firstAutoRead.resolve({
        ...initial,
        phase: 'completed',
        updatedAt: 30,
        title: 'Updated from event',
        prs: [openPr],
      });
      await Promise.resolve();
    });
    expect(result.current.summary?.prs).toEqual([]);
    expect(result.current.summary?.phase).toBe('completed');
    expect(result.current.summary?.title).toBe('Updated from event');

    await act(async () => {
      secondEvent.resolve();
      await Promise.resolve();
    });
    expect(getSession).toHaveBeenCalledTimes(3);

    await act(async () => {
      secondAutoRead.resolve({
        ...initial,
        phase: 'completed',
        updatedAt: 40,
        prs: [secondPr],
      });
      await Promise.resolve();
    });
    expect(result.current.summary?.prs).toEqual([secondPr]);
  });

  it('retains PRs applied during initial load and preserves a newer authoritative summary over an even older read', async () => {
    const sessionId = 's1';
    const initialLoad = Promise.withResolvers<ManagedAgentSessionSummary>();
    const earlierRead = Promise.withResolvers<ManagedAgentSessionSummary>();
    const newerRead = Promise.withResolvers<ManagedAgentSessionSummary>();
    const getSession = vi
      .fn()
      .mockReturnValueOnce(initialLoad.promise)
      .mockReturnValueOnce(earlierRead.promise)
      .mockReturnValueOnce(newerRead.promise);
    const provider = makeProvider({ getSession });

    const { result } = renderHook(() =>
      useManagedSession(provider, 'client-1', sessionId),
    );
    expect(getSession).toHaveBeenCalledTimes(1);

    act(() => result.current.applyPrs(sessionId, []));
    await act(async () => {
      initialLoad.resolve(
        makeManagedSessionSummary(sessionId, { prs: [openPr] }),
      );
      await Promise.resolve();
    });
    expect(result.current.summary?.prs).toEqual([]);

    const older = result.current.refreshSummary();
    act(() => result.current.applyPrs(sessionId, [mergedPr]));
    const newer = result.current.refreshSummary();

    await act(async () => {
      newerRead.resolve(
        makeManagedSessionSummary(sessionId, {
          updatedAt: 40,
          prs: undefined,
        }),
      );
      await newer;
    });
    expect(result.current.summary?.prs).toBeUndefined();

    await act(async () => {
      earlierRead.resolve(
        makeManagedSessionSummary(sessionId, {
          updatedAt: 30,
          title: 'Older title',
          prs: [openPr],
        }),
      );
      await older;
    });
    expect(result.current.summary?.prs).toBeUndefined();
    expect(result.current.summary?.title).toBe('Older title');
  });

  it('keeps the newer PR snapshot when two reads after a write resolve in reverse order', async () => {
    const sessionId = 's1';
    const initial = makeManagedSessionSummary(sessionId, { prs: [openPr] });
    const delayed = Promise.withResolvers<ManagedAgentSessionSummary>();
    const provider = makeProvider({
      getSession: vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValueOnce({ ...initial, prs: undefined })
        .mockResolvedValueOnce({ ...initial, prs: [secondPr] }),
    });
    const { result } = renderHook(() =>
      useManagedSession(provider, 'client-1', sessionId),
    );
    await act(async () => {});
    act(() => result.current.applyPrs(sessionId, [mergedPr]));
    const older = result.current.refreshSummary();
    await act(async () => {
      await result.current.refreshSummary();
    });
    expect(result.current.summary?.prs).toBeUndefined();
    await act(async () => {
      delayed.resolve({ ...initial, prs: [mergedPr] });
      await older;
    });
    expect(result.current.summary?.prs).toBeUndefined();
    await act(async () => {
      await result.current.refreshSummary();
    });
    expect(result.current.summary?.prs).toEqual([secondPr]);
  });

  it('resets PR protection and invalidates captured applyPrs across provider, clientId, sessionId, and unmount', async () => {
    const s1A = makeManagedSessionSummary('s1', { prs: [openPr] });
    const s1B = makeManagedSessionSummary('s1', { prs: [secondPr] });
    const s2A = makeManagedSessionSummary('s2', { prs: [mergedPr] });
    const providerA = makeProvider({
      storageKey: 'provider-a',
      getSession: vi.fn((id: string) =>
        Promise.resolve(id === 's2' ? s2A : s1A),
      ),
    });
    const providerB = makeProvider({
      storageKey: 'provider-b',
      getSession: vi.fn().mockResolvedValue(s1B),
    });

    const { result, rerender, unmount } = renderHook(
      ({
        provider,
        clientId,
        sessionId,
      }: {
        provider: ManagedAgentProvider;
        clientId: string;
        sessionId: string;
      }) => useManagedSession(provider, clientId, sessionId),
      {
        initialProps: {
          provider: providerA,
          clientId: 'client-1',
          sessionId: 's1',
        },
      },
    );
    await act(async () => {});
    const capturedFromProviderA = result.current.applyPrs;
    const capturedRefreshFromProviderA = result.current.refreshSummary;

    act(() => capturedFromProviderA('s1', []));
    expect(result.current.summary?.prs).toEqual([]);

    // Switch provider: providerB must not inherit providerA's cleared PRs.
    rerender({ provider: providerB, clientId: 'client-1', sessionId: 's1' });
    await act(async () => {});
    expect(result.current.summary?.prs).toEqual([secondPr]);
    act(() => capturedFromProviderA('s1', []));
    expect(result.current.summary?.prs).toEqual([secondPr]);
    await act(async () => {
      expect(await capturedRefreshFromProviderA()).toBeUndefined();
    });
    expect(result.current.summary?.prs).toEqual([secondPr]);

    // Switch back to providerA: original callback stays dead and fresh GET wins.
    rerender({ provider: providerA, clientId: 'client-1', sessionId: 's1' });
    await act(async () => {});
    expect(result.current.summary?.prs).toEqual([openPr]);
    act(() => capturedFromProviderA('s1', []));
    expect(result.current.summary?.prs).toEqual([openPr]);

    // Switch clientId and return: old client callback stays dead.
    const capturedFromClient1 = result.current.applyPrs;
    act(() => capturedFromClient1('s1', [secondPr]));
    expect(result.current.summary?.prs).toEqual([secondPr]);

    rerender({ provider: providerA, clientId: 'client-2', sessionId: 's1' });
    await act(async () => {});
    expect(result.current.summary?.prs).toEqual([openPr]);
    act(() => capturedFromClient1('s1', []));
    expect(result.current.summary?.prs).toEqual([openPr]);

    rerender({ provider: providerA, clientId: 'client-1', sessionId: 's1' });
    await act(async () => {});
    expect(result.current.summary?.prs).toEqual([openPr]);
    act(() => capturedFromClient1('s1', []));
    expect(result.current.summary?.prs).toEqual([openPr]);

    // Switch session s1 -> s2 -> s1: confirmation from s1 must not leak to s2
    // or freeze the fresh GET when returning to s1.
    const activeApply = result.current.applyPrs;
    act(() => activeApply('s1', []));
    expect(result.current.summary?.prs).toEqual([]);

    rerender({ provider: providerA, clientId: 'client-1', sessionId: 's2' });
    await act(async () => {});
    expect(result.current.summary?.prs).toEqual([mergedPr]);
    act(() => activeApply('s1', [secondPr]));
    expect(result.current.summary?.prs).toEqual([mergedPr]);

    rerender({ provider: providerA, clientId: 'client-1', sessionId: 's1' });
    await act(async () => {});
    expect(result.current.summary?.prs).toEqual([openPr]);

    // Unmount: captured callback becomes a no-op without throwing.
    const beforeUnmount = result.current.applyPrs;
    unmount();
    expect(() => beforeUnmount('s1', [])).not.toThrow();
  });
});
