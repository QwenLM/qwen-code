/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonConnectionState } from '../daemon/session/types.js';
import { useQueuedModelConfirmation } from './use-queued-model-confirmation';

type ConfirmationConnection = Pick<
  DaemonConnectionState,
  'sessionId' | 'currentModel' | 'modelBoundary'
>;

function connection(
  overrides: Partial<ConfirmationConnection> = {},
): ConfirmationConnection {
  return {
    sessionId: 'session-1',
    currentModel: 'alpha',
    modelBoundary: {
      sessionId: 'session-1',
      revision: 1,
      id: 'intent-1',
      modelId: 'beta',
    },
    ...overrides,
  };
}

const queuedResult = {
  _meta: {
    modelBoundary: {
      sessionId: 'session-1',
      revision: 1,
      id: 'intent-1',
      modelId: 'beta',
    },
  },
};

describe('useQueuedModelConfirmation', () => {
  afterEach(cleanup);

  it('confirms a queued pick once the model switches', () => {
    const onConfirmed = vi.fn();
    const { result, rerender } = renderHook(
      ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
      { initialProps: { conn: connection() } },
    );
    let queued = false;
    act(() => {
      queued = result.current.resolve(
        'session-1',
        undefined,
        queuedResult,
        'beta',
      );
    });
    expect(queued).toBe(true);
    expect(onConfirmed).not.toHaveBeenCalled();
    rerender({
      conn: connection({
        currentModel: 'beta',
        modelBoundary: { sessionId: 'session-1', revision: 2 },
      }),
    });
    expect(onConfirmed).toHaveBeenCalledOnce();
    expect(onConfirmed).toHaveBeenCalledWith('beta');
  });

  it('does not confirm a cancelled queued pick', () => {
    const onConfirmed = vi.fn();
    const { result, rerender } = renderHook(
      ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
      { initialProps: { conn: connection() } },
    );
    act(() => {
      result.current.resolve('session-1', undefined, queuedResult, 'beta');
    });
    act(() => {
      expect(
        result.current.resolve(
          'session-1',
          { cancelPending: 'intent-1' },
          { _meta: { modelBoundary: { sessionId: 'session-1', revision: 2 } } },
          '',
        ),
      ).toBe(false);
    });
    rerender({
      conn: connection({
        currentModel: 'beta',
        modelBoundary: { sessionId: 'session-1', revision: 3 },
      }),
    });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('confirms an immediate non-queued selection', () => {
    const onConfirmed = vi.fn();
    const { result } = renderHook(
      ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
      { initialProps: { conn: connection() } },
    );
    let queued = true;
    act(() => {
      queued = result.current.resolve('session-1', undefined, {}, 'beta');
    });
    expect(queued).toBe(false);
    expect(onConfirmed).toHaveBeenCalledWith('beta');
  });

  it('confirms after the pending clear event that precedes model_switched', () => {
    const onConfirmed = vi.fn();
    const { result, rerender } = renderHook(
      ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
      { initialProps: { conn: connection() } },
    );
    act(() => {
      result.current.resolve('session-1', undefined, queuedResult, 'beta');
    });
    rerender({
      conn: connection({
        modelBoundary: { sessionId: 'session-1', revision: 2 },
      }),
    });
    expect(onConfirmed).not.toHaveBeenCalled();
    rerender({
      conn: connection({
        currentModel: 'beta',
        modelBoundary: { sessionId: 'session-1', revision: 2 },
      }),
    });
    expect(onConfirmed).toHaveBeenCalledOnce();
    expect(onConfirmed).toHaveBeenCalledWith('beta');
  });

  it('drops a queued pick when another pending intent replaces it', () => {
    const onConfirmed = vi.fn();
    const { result, rerender } = renderHook(
      ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
      { initialProps: { conn: connection() } },
    );
    act(() => {
      result.current.resolve('session-1', undefined, queuedResult, 'beta');
    });
    rerender({
      conn: connection({
        modelBoundary: {
          sessionId: 'session-1',
          revision: 2,
          id: 'intent-2',
          modelId: 'gamma',
        },
      }),
    });
    rerender({
      conn: connection({
        currentModel: 'beta',
        modelBoundary: { sessionId: 'session-1', revision: 3 },
      }),
    });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('drops a queued pick when the model switches to another model', () => {
    const onConfirmed = vi.fn();
    const { result, rerender } = renderHook(
      ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
      { initialProps: { conn: connection() } },
    );
    act(() => {
      result.current.resolve('session-1', undefined, queuedResult, 'beta');
    });
    rerender({
      conn: connection({
        modelBoundary: { sessionId: 'session-1', revision: 2 },
      }),
    });
    rerender({
      conn: connection({
        currentModel: 'gamma',
        modelBoundary: { sessionId: 'session-1', revision: 3 },
      }),
    });
    rerender({
      conn: connection({
        currentModel: 'beta',
        modelBoundary: { sessionId: 'session-1', revision: 4 },
      }),
    });
    expect(onConfirmed).not.toHaveBeenCalled();
  });
});
