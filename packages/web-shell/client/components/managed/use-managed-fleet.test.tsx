// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import type { ManagedFleetState } from './use-managed-fleet';
import { useManagedFleet, useOverviewManagedFleet } from './use-managed-fleet';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

function makeSession(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 'ms-1',
    title: 'Managed session',
    workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    createdAt: 1_700_000_000_000,
    admittedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    phase: 'completed',
    lifecycleStatus: 'active',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
    ...overrides,
  };
}

function makeWorkspace(): ManagedAgentWorkspace {
  return {
    workspaceId: 'ws-1',
    displayName: 'qwen-code',
    state: 'active',
    canCreateSession: true,
    defaultCwdRelative: '.',
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeListProvider(
  listSessions: ManagedAgentProvider['listSessions'],
): ManagedAgentProvider {
  return {
    storageKey: 'hook-test-provider',
    canCancel: true,
    listSessions,
  } as unknown as ManagedAgentProvider;
}

describe('useManagedFleet polling and lifecycle', () => {
  it('skips poll ticks while a refresh is in flight and keeps settled empty fleets from blinking loading', async () => {
    vi.useFakeTimers();
    const first = deferred<{ sessions: ManagedAgentSessionSummary[] }>();
    const second = deferred<{ sessions: ManagedAgentSessionSummary[] }>();
    const signals: Array<AbortSignal | undefined> = [];
    const listSessions = vi
      .fn()
      .mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
        signals.push(options.signal);
        return first.promise;
      })
      .mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
        signals.push(options.signal);
        return second.promise;
      });
    const provider = makeListProvider(
      listSessions as unknown as ManagedAgentProvider['listSessions'],
    );
    let latest: ManagedFleetState | undefined;
    function Harness() {
      latest = useManagedFleet({ provider });
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });
    await flushPromises();
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(latest?.loading).toBe(true);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    await flushPromises();
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    await act(async () => {
      first.resolve({ sessions: [] });
      await Promise.resolve();
    });
    await flushPromises();
    expect(latest?.loading).toBe(false);
    expect(latest?.snapshot.sessions).toEqual([]);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    await flushPromises();
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);
    expect(latest?.loading).toBe(false);

    await act(async () => {
      second.resolve({ sessions: [makeSession()] });
      await Promise.resolve();
    });
    await flushPromises();
    expect(latest?.snapshot.sessions).toHaveLength(1);
    expect(latest?.loading).toBe(false);
  });

  it('aborts the in-flight refresh on explicit reload and retains the last snapshot on transient errors', async () => {
    const first = deferred<{ sessions: ManagedAgentSessionSummary[] }>();
    const second = deferred<{ sessions: ManagedAgentSessionSummary[] }>();
    const signals: Array<AbortSignal | undefined> = [];
    const listSessions = vi
      .fn()
      .mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
        signals.push(options.signal);
        return first.promise;
      })
      .mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
        signals.push(options.signal);
        return second.promise;
      })
      .mockRejectedValueOnce(new Error('transient failure'));
    const provider = makeListProvider(
      listSessions as unknown as ManagedAgentProvider['listSessions'],
    );
    let latest: ManagedFleetState | undefined;
    function Harness() {
      latest = useManagedFleet({ provider });
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });
    await flushPromises();
    expect(listSessions).toHaveBeenCalledTimes(1);

    // Explicit reload while the first refresh is still in flight supersedes it.
    let supersedePromise: Promise<void> = Promise.resolve();
    act(() => {
      supersedePromise = latest!.reload();
    });
    await flushPromises();
    expect(signals[0]?.aborted).toBe(true);
    expect(listSessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      first.reject(new DOMException('Aborted', 'AbortError'));
      second.resolve({ sessions: [makeSession()] });
      await supersedePromise;
    });
    await flushPromises();
    expect(latest?.snapshot.sessions).toHaveLength(1);
    expect(latest?.error).toBeNull();

    // A transient refresh failure keeps the previous snapshot and surfaces the error.
    let failingPromise: Promise<void> = Promise.resolve();
    act(() => {
      failingPromise = latest!.reload();
    });
    await act(async () => {
      await failingPromise;
    });
    await flushPromises();
    expect(latest?.error?.message).toBe('transient failure');
    expect(latest?.snapshot.sessions).toHaveLength(1);
    expect(latest?.loading).toBe(false);
  });

  it('does not poll while the document is hidden', async () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(
      document,
      'visibilityState',
    );
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    const listSessions = vi.fn(async () => ({ sessions: [] }));
    const provider = makeListProvider(
      listSessions as unknown as ManagedAgentProvider['listSessions'],
    );
    function Harness() {
      useManagedFleet({ provider });
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });
    await flushPromises();
    expect(listSessions).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    await flushPromises();
    expect(listSessions).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    await flushPromises();
    expect(listSessions).toHaveBeenCalledTimes(2);

    if (original) {
      Object.defineProperty(document, 'visibilityState', original);
    } else {
      delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  it('clears the previous snapshot and surfaces loading when provider identity changes', async () => {
    const providerA = makeListProvider(
      vi.fn(async () => ({ sessions: [makeSession({ sessionId: 'ms-a' })] })),
    );
    const pendingB = deferred<{ sessions: ManagedAgentSessionSummary[] }>();
    const providerB = makeListProvider(vi.fn(async () => pendingB.promise));
    let latest: ManagedFleetState | undefined;
    function Harness({ provider }: { provider: ManagedAgentProvider }) {
      latest = useManagedFleet({ provider });
      return null;
    }
    act(() => {
      root.render(<Harness provider={providerA} />);
    });
    await flushPromises();
    expect(latest?.snapshot.sessions.map((item) => item.sessionId)).toEqual([
      'ms-a',
    ]);
    expect(latest?.loading).toBe(false);

    act(() => {
      root.render(<Harness provider={providerB} />);
    });
    await flushPromises();
    expect(latest?.snapshot.sessions).toEqual([]);
    expect(latest?.loading).toBe(true);
    expect(latest?.error).toBeNull();

    await act(async () => {
      pendingB.reject(new Error('provider B down'));
      await Promise.resolve();
    });
    await flushPromises();
    expect(latest?.snapshot.sessions).toEqual([]);
    expect(latest?.error?.message).toBe('provider B down');
    expect(latest?.loading).toBe(false);
  });
});

describe('useOverviewManagedFleet local git failure handling', () => {
  function setupHarness() {
    let behavior: 'fail' | 'ok' = 'fail';
    const gitReader = {
      workspaceGit: vi.fn(async function (this: unknown) {
        if (this !== gitReader) return undefined;
        if (behavior === 'ok') {
          return {
            v: 2 as const,
            workspaceCwd: '/home/dev/qwen-code',
            branch: 'feat/shared',
            unstaged: 2,
          };
        }
        throw new Error('git failed');
      }),
    };
    const workspaceGit = gitReader.workspaceGit;
    const listSessions = vi.fn(async () => ({ sessions: [makeSession()] }));
    const provider = {
      storageKey: 'overview-hook-test',
      canCancel: true,
      listSessions,
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [makeWorkspace()],
          supported: true,
          canImportLocalDirectory: true,
        })),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      sessionWorktrees: {
        list: vi.fn(async () => ({ data: [] })),
        options: vi.fn(async () => ({
          supported: true,
          currentBranch: 'feat/shared',
          baseCommit: '3fe1f393',
          branches: ['main', 'feat/shared'],
        })),
        inspect: vi.fn(),
        cleanup: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    const localWorkspace: DaemonWorkspaceCapability = {
      id: 'local-1',
      cwd: '/home/dev/qwen-code',
      displayName: 'qwen-code',
      primary: true,
      trusted: true,
    };
    const workspaceClient = {
      workspaceByCwd: vi.fn(() => gitReader),
    };
    const filterCounts = {
      all: 0,
      attention: 0,
      error: 0,
      running: 0,
      background: 0,
      prAttention: 0,
      prMerged: 0,
      idle: 0,
    };
    let latest: ReturnType<typeof useOverviewManagedFleet> | undefined;
    function Harness(props: {
      daemonAvailable: boolean;
      localCards: never[];
      registeredWorkspaces: DaemonWorkspaceCapability[];
    }) {
      latest = useOverviewManagedFleet({
        managedFleet: { provider },
        registeredWorkspaces: props.registeredWorkspaces,
        localCards: props.localCards,
        localFilterCounts: filterCounts,
        searchQuery: '',
        daemonAvailable: props.daemonAvailable,
        workspaceClient,
        onClearLocalSelection: vi.fn(),
      });
      return null;
    }
    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness
            daemonAvailable={true}
            localCards={[]}
            registeredWorkspaces={[localWorkspace]}
          />
        </I18nProvider>,
      );
    });
    return {
      latest: () => latest,
      workspaceGit,
      localWorkspace,
      Harness,
      setBehavior: (next: 'fail' | 'ok') => {
        behavior = next;
      },
    };
  }

  it('records degradation on the snapshot and avoids re-probing on local-state changes until an explicit refresh', async () => {
    const { latest, workspaceGit, localWorkspace, Harness } = setupHarness();
    await flushPromises();

    expect(workspaceGit).toHaveBeenCalledTimes(1);
    expect(latest()?.fleet.snapshot.partialWarnings).toContain('localGit');
    expect(latest()?.fleet.snapshot.sessions).toHaveLength(1);

    // Local-state change: daemon visibility key changes and triggers a reload,
    // but the failed probe must not repeat until an explicit refresh.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness
            daemonAvailable={false}
            localCards={[]}
            registeredWorkspaces={[localWorkspace]}
          />
        </I18nProvider>,
      );
    });
    await flushPromises();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness
            daemonAvailable={true}
            localCards={[]}
            registeredWorkspaces={[localWorkspace]}
          />
        </I18nProvider>,
      );
    });
    await flushPromises();
    expect(workspaceGit).toHaveBeenCalledTimes(1);
    expect(latest()?.fleet.snapshot.partialWarnings).toContain('localGit');

    // Explicit refresh clears the sticky failure and retries once.
    let reloadPromise: Promise<void> = Promise.resolve();
    act(() => {
      reloadPromise = latest()!.reload();
    });
    await act(async () => {
      await reloadPromise;
      await Promise.resolve();
    });
    await flushPromises();
    expect(workspaceGit).toHaveBeenCalledTimes(2);
  });

  it('invokes workspaceGit with its workspace receiver intact', async () => {
    const { latest, workspaceGit, setBehavior } = setupHarness();
    setBehavior('ok');
    await flushPromises();
    expect(workspaceGit).toHaveBeenCalledTimes(1);
    expect(latest()?.fleet.snapshot.partialWarnings).not.toContain('localGit');
    expect(
      latest()?.fleet.snapshot.sessions[0]?.git?.sharedLocalDirtyCount,
    ).toBe(2);
  });

  it('cancels a stalled local git probe on refresh without poisoning later probes', async () => {
    const { latest, workspaceGit, localWorkspace, Harness, setBehavior } =
      setupHarness();
    setBehavior('ok');
    const probeOne = deferred<DaemonWorkspaceGitStatus>();
    const probeTwo = deferred<DaemonWorkspaceGitStatus>();
    const probeThree = deferred<DaemonWorkspaceGitStatus>();
    workspaceGit
      .mockImplementationOnce(() => probeOne.promise)
      .mockImplementationOnce(() => probeTwo.promise)
      .mockImplementationOnce(() => probeThree.promise);

    await flushPromises();
    expect(workspaceGit).toHaveBeenCalledTimes(1);
    expect(latest()?.fleet.loading).toBe(true);

    let secondReload: Promise<void> = Promise.resolve();
    act(() => {
      secondReload = latest()!.reload();
    });
    await flushPromises();
    expect(workspaceGit).toHaveBeenCalledTimes(2);

    // A late rejection from the superseded probe must not poison the sticky
    // failure flag for later probes.
    probeOne.reject(new Error('stale git failure'));
    await flushPromises();
    await act(async () => {
      probeTwo.resolve({
        v: 2 as const,
        workspaceCwd: '/home/dev/qwen-code',
        branch: 'feat/shared',
        unstaged: 2,
      });
      await secondReload;
    });
    await flushPromises();
    expect(latest()?.fleet.snapshot.partialWarnings).not.toContain('localGit');
    expect(
      latest()?.fleet.snapshot.sessions[0]?.git?.sharedLocalDirtyCount,
    ).toBe(2);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness
            daemonAvailable={true}
            localCards={[]}
            registeredWorkspaces={[
              localWorkspace,
              {
                ...localWorkspace,
                id: 'local-2',
                cwd: '/home/dev/other',
                displayName: 'other',
              },
            ]}
          />
        </I18nProvider>,
      );
    });
    await flushPromises();
    expect(workspaceGit).toHaveBeenCalledTimes(3);
    await act(async () => {
      probeThree.resolve({
        v: 2 as const,
        workspaceCwd: '/home/dev/qwen-code',
        branch: 'feat/shared',
        unstaged: 1,
      });
      await Promise.resolve();
    });
    await flushPromises();
    expect(latest()?.fleet.snapshot.partialWarnings).not.toContain('localGit');
  });
});
