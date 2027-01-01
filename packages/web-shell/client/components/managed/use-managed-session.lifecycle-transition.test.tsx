/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isManagedSessionTransitioningLifecycle,
  managedSessionDisplayLifecycleState,
  type ManagedAgentProvider,
  type ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { useManagedSession } from './use-managed-session';

function makeSummary(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 'session-1',
    title: 'Lifecycle session',
    createdAt: 100,
    admittedAt: 100,
    updatedAt: 200,
    lastSequence: 5,
    phase: 'cancelled',
    runtimeReady: false,
    runtimeState: 'unknown',
    lifecycleStatus: 'closing',
    capabilities: { canSend: false, canCancel: false, sessionClose: true },
    recovery: {
      state: 'operator_required',
      reasonCode: 'session_not_active',
      nextTurnAllowed: false,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: true,
      },
    },
    ...overrides,
  };
}

describe('useManagedSession closing-to-closed lifecycle transitions', () => {
  let root: Root | null = null;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    vi.restoreAllMocks();
  });

  it('adopts non-stale failed-close and confirmed-closed updates even when updatedAt and lastSequence do not advance', async () => {
    const running = makeSummary({
      lifecycleStatus: 'closing',
      lifecycleOperation: {
        operationId: 'op-close',
        type: 'close',
        status: 'running',
      },
    });
    const failed = makeSummary({
      lifecycleStatus: 'closing',
      lifecycleOperation: {
        operationId: 'op-close',
        type: 'close',
        status: 'failed',
        failureCode: 'workspace_busy',
      },
    });
    const closed = makeSummary({
      lifecycleStatus: 'closed',
      lifecycleOperation: undefined,
    });

    const getSession = vi
      .fn()
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(closed);
    const provider = {
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 5 }),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;

    let latest!: ReturnType<typeof useManagedSession>;
    function Probe() {
      latest = useManagedSession(provider, 'c', 'session-1');
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe />);
    });
    expect(latest.summary?.lifecycleStatus).toBe('closing');
    expect(latest.summary?.lifecycleOperation?.status).toBe('running');

    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.lifecycleStatus).toBe('closing');
    expect(latest.summary?.lifecycleOperation).toMatchObject({
      status: 'failed',
      failureCode: 'workspace_busy',
    });

    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.lifecycleStatus).toBe('closed');
    expect(latest.summary?.lifecycleOperation).toBeUndefined();
  });

  it('never regresses a confirmed closed summary back to closing on an equal-timestamp read', async () => {
    const closed = makeSummary({
      lifecycleStatus: 'closed',
      lifecycleOperation: undefined,
    });
    const olderClosing = makeSummary({
      lifecycleStatus: 'closing',
      lifecycleOperation: {
        operationId: 'op-close',
        type: 'close',
        status: 'running',
      },
    });

    const getSession = vi
      .fn()
      .mockResolvedValueOnce(closed)
      .mockResolvedValueOnce(olderClosing);
    const provider = {
      getSession,
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 5 }),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((resolve) =>
          opts.signal.addEventListener('abort', resolve),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;

    let latest!: ReturnType<typeof useManagedSession>;
    function Probe() {
      latest = useManagedSession(provider, 'c', 'session-1');
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe />);
    });
    expect(latest.summary?.lifecycleStatus).toBe('closed');

    await act(async () => {
      await latest.refreshSummary();
    });
    expect(latest.summary?.lifecycleStatus).toBe('closed');
    expect(latest.summary?.lifecycleOperation).toBeUndefined();
  });

  it.each(['closed', 'archived'] as const)(
    'allows forward %s -> deleting (running and failed) lifecycle transitions',
    async (initialStatus) => {
      const initial = makeSummary({
        lifecycleStatus: initialStatus,
        lifecycleOperation: undefined,
      });
      const deleting = makeSummary({
        updatedAt: 201,
        lifecycleStatus: 'deleting',
        lifecycleOperation: {
          operationId: 'op-del-1',
          type: 'delete',
          status: 'running',
        },
      });
      const deleteFailed = makeSummary({
        updatedAt: 201,
        lifecycleStatus: 'deleting',
        lifecycleOperation: {
          operationId: 'op-del-1',
          type: 'delete',
          status: 'failed',
          failureCode: 'workspace_busy',
        },
      });

      const getSession = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(deleting)
        .mockResolvedValueOnce(deleteFailed);
      const provider = {
        getSession,
        getTranscript: vi
          .fn()
          .mockResolvedValue({ events: [], lastEventId: 5 }),
        async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
          await new Promise((resolve) =>
            opts.signal.addEventListener('abort', resolve),
          );
          yield* [];
        },
      } as unknown as ManagedAgentProvider;

      let latest!: ReturnType<typeof useManagedSession>;
      function Probe() {
        latest = useManagedSession(provider, 'c', 'session-1');
        return null;
      }

      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(<Probe />);
      });
      expect(latest.summary?.lifecycleStatus).toBe(initialStatus);
      expect(
        managedSessionDisplayLifecycleState(initial, {
          action: 'delete',
          kind: 'delete',
          status: 'submitting',
          canConfirm: true,
        }),
      ).toBe('deleting');
      expect(
        isManagedSessionTransitioningLifecycle(initial, {
          action: 'delete',
          kind: 'delete',
          status: 'submitting',
          canConfirm: true,
        }),
      ).toBe(true);

      await act(async () => {
        await latest.refreshSummary();
      });
      expect(latest.summary?.lifecycleStatus).toBe('deleting');
      expect(latest.summary?.lifecycleOperation?.status).toBe('running');

      await act(async () => {
        await latest.refreshSummary();
      });
      expect(latest.summary?.lifecycleStatus).toBe('deleting');
      expect(latest.summary?.lifecycleOperation).toMatchObject({
        type: 'delete',
        status: 'failed',
        failureCode: 'workspace_busy',
      });
    },
  );
});
