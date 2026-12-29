// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import { useManagedGitCatalogSync } from './managed-git-session';

const base = 'a'.repeat(40);
const mkRow = (branch?: string) =>
  ({
    sessionId: 's1',
    updatedAt: 1,
    workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
    worktree: branch
      ? {
          sessionId: 's1',
          workspaceId: 'ws',
          cwdRelative: '.',
          id: 'tree',
          revision: 1,
          branch,
          baseCommit: base,
          state: 'ready',
          gitInspect: false,
        }
      : undefined,
  }) as unknown as ManagedAgentSessionSummary;

function setupHost(
  initialDetail: ManagedAgentSessionSummary,
  initialListed: ManagedAgentSessionSummary | undefined,
  fetchTimeoutMs = 30_000,
) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  let setListedState!: (r: ManagedAgentSessionSummary | undefined) => void;
  let onFetch!: (
    id: string,
    signal: AbortSignal,
  ) => Promise<ManagedAgentSessionSummary>;
  let recordPage!: (r: ManagedAgentSessionSummary) => void;

  function HookHost({ detail }: { detail: ManagedAgentSessionSummary }) {
    const [listed, setListed] = useState(initialListed);
    setListedState = setListed;
    // Fresh array/map identities on every render to test ref-stability
    useManagedGitCatalogSync(
      's1',
      [detail],
      [detail],
      listed ? new Map([['s1', listed]]) : new Map(),
      (id, signal) => onFetch(id, signal),
      (row) => recordPage(row),
      fetchTimeoutMs,
    );
    return null;
  }

  const render = (detail: ManagedAgentSessionSummary) => {
    act(() => root.render(<HookHost detail={detail} />));
  };

  return {
    render,
    setListed: (row: ManagedAgentSessionSummary | undefined) =>
      act(() => setListedState(row)),
    bind: (fetchFn: typeof onFetch, recordFn: typeof recordPage) => {
      onFetch = fetchFn;
      recordPage = recordFn;
    },
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it.each([
  'no worktree',
  'identical read-only worktree without grants',
] as const)('never refreshes a read-only session (%s)', (scenario) => {
  vi.useFakeTimers();
  const detail = scenario === 'no worktree' ? mkRow(undefined) : mkRow('main');
  const h = setupHost(detail, detail);
  const fetchSpy = vi.fn(async () => mkRow('main'));
  const recordSpy = vi.fn();
  h.bind(fetchSpy, recordSpy);
  try {
    h.render(detail);
    for (let i = 0; i < 30; i++) {
      h.render(detail);
      act(() => vi.advanceTimersByTime(2_000));
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(recordSpy).not.toHaveBeenCalled();
  } finally {
    h.cleanup();
    vi.useRealTimers();
  }
});

it('runs targeted single-flight session fetches, never interrupts a 5s slow fetch and stops on convergence', async () => {
  vi.useFakeTimers();
  const h = setupHost(mkRow('other-branch'), mkRow('main'));
  const signals: AbortSignal[] = [];
  const ids: string[] = [];
  const pending: Array<() => void> = [];
  const recordSpy = vi.fn((row: ManagedAgentSessionSummary) =>
    h.setListed(row),
  );
  h.bind(
    (id, signal) =>
      new Promise<ManagedAgentSessionSummary>((resolve) => {
        ids.push(id);
        signals.push(signal);
        pending.push(() => resolve(mkRow('other-branch')));
      }),
    recordSpy,
  );
  try {
    h.render(mkRow('other-branch'));
    await act(async () => {
      vi.advanceTimersByTime(0);
      await Promise.resolve();
    });
    expect(ids).toEqual(['s1']);
    expect(signals).toHaveLength(1);

    for (let i = 0; i < 20; i++) {
      h.render(mkRow('other-branch'));
      act(() => vi.advanceTimersByTime(500));
      await act(async () => Promise.resolve());
    }
    expect(ids).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    await act(async () => {
      pending.shift()!();
      await Promise.resolve();
    });
    act(() => vi.advanceTimersByTime(10_000));
    expect(ids).toHaveLength(1);
    expect(recordSpy).toHaveBeenCalledTimes(1);
  } finally {
    h.cleanup();
    vi.useRealTimers();
  }
});

it('recovers from a rejected targeted refresh after cooldown without overlap', async () => {
  vi.useFakeTimers();
  const h = setupHost(mkRow('other-branch'), mkRow('main'));
  let attempts = 0;
  h.bind(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary failure');
      return mkRow('other-branch');
    },
    (row) => h.setListed(row),
  );
  try {
    h.render(mkRow('other-branch'));
    await act(async () => {
      vi.advanceTimersByTime(0);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempts).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(1_999);
      await Promise.resolve();
    });
    expect(attempts).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(2);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempts).toBe(2);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(attempts).toBe(2);
  } finally {
    h.cleanup();
    vi.useRealTimers();
  }
});

it('aborts in-flight targeted fetch on unmount and discards late results', async () => {
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  let capturedSignal: AbortSignal | undefined;
  let resolveLate: (() => void) | undefined;
  const recordSpy = vi.fn();
  function Host({ open }: { open: boolean }) {
    useManagedGitCatalogSync(
      open ? 's1' : undefined,
      [mkRow('other-branch')],
      [mkRow('other-branch')],
      new Map([['s1', mkRow('main')]]),
      (_id, signal) =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          capturedSignal = signal;
          resolveLate = () => resolve(mkRow('other-branch'));
        }),
      recordSpy,
    );
    return null;
  }
  try {
    act(() => root.render(<Host open={true} />));
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);
    act(() => root.render(<Host open={false} />));
    expect(capturedSignal!.aborted).toBe(true);
    await act(async () => {
      resolveLate!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(recordSpy).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});

it('self-aborts a permanently hung session fetch via timeout and retries after cooldown', async () => {
  vi.useFakeTimers();
  const h = setupHost(mkRow('other-branch'), mkRow('main'), 100);
  const signals: AbortSignal[] = [];
  let attempts = 0;
  h.bind(
    (_id, signal) =>
      new Promise<ManagedAgentSessionSummary>((resolve, reject) => {
        attempts += 1;
        signals.push(signal);
        signal.addEventListener('abort', () => reject(new Error('aborted')));
        if (attempts >= 2) resolve(mkRow('other-branch'));
      }),
    (row) => h.setListed(row),
  );
  try {
    h.render(mkRow('other-branch'));
    await act(async () => {
      vi.advanceTimersByTime(0);
      await Promise.resolve();
    });
    expect(attempts).toBe(1);
    expect(signals[0].aborted).toBe(false);

    // Advance past 100ms timeout: first hung fetch must be aborted and second attempt scheduled after cooldown
    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signals[0].aborted).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempts).toBe(2);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(attempts).toBe(2);
  } finally {
    h.cleanup();
    vi.useRealTimers();
  }
});
