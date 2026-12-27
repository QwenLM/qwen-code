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

const boundary = {
  sessionId: 'session-1',
  revision: 1,
  id: 'intent-1',
  modelId: 'beta',
};
const queuedResult = { _meta: { modelBoundary: boundary } };
const clearedResult = {
  _meta: {
    modelBoundary: { sessionId: 'session-1', revision: 2 },
    modelBoundaryCancelled: true,
  },
};
const cancelSelection = { cancelPending: 'intent-1' };

function connection(
  overrides: Partial<ConfirmationConnection> = {},
): ConfirmationConnection {
  return {
    sessionId: 'session-1',
    currentModel: 'alpha',
    modelBoundary: boundary,
    ...overrides,
  };
}

function withBoundary(
  revision: number,
  overrides: Partial<ConfirmationConnection> = {},
): ConfirmationConnection {
  return connection({
    ...overrides,
    modelBoundary: { sessionId: 'session-1', revision },
  });
}

function setup() {
  const onConfirmed = vi.fn();
  const hook = renderHook(
    ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
    { initialProps: { conn: connection() } },
  );
  return {
    onConfirmed,
    ...hook,
    track: () =>
      act(() => {
        hook.result.current.resolve(
          'session-1',
          undefined,
          queuedResult,
          'beta',
        );
      }),
  };
}

describe('useQueuedModelConfirmation', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('does not confirm a cancelled queued pick', () => {
    const { result, rerender, onConfirmed, track } = setup();
    track();
    expect(
      result.current.resolve('session-1', cancelSelection, clearedResult, ''),
    ).toBe(false);
    rerender({ conn: withBoundary(3, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('ignores stale boundaries and confirms a cancel raced with apply', () => {
    const { result, rerender, onConfirmed, track } = setup();
    track();
    expect(result.current.resolve('session-1', cancelSelection, {}, '')).toBe(
      false,
    );
    rerender({
      conn: connection({
        modelBoundary: {
          sessionId: 'session-1',
          revision: 0,
          id: 'stale',
          modelId: 'old',
        },
      }),
    });
    rerender({ conn: withBoundary(2, { currentModel: 'beta' }) });
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('drops a queued pick when the boundary epoch changes', () => {
    const { rerender, onConfirmed, track } = setup();
    track();
    rerender({
      conn: connection({
        modelBoundary: {
          sessionId: 'session-1',
          epoch: 'epoch-2',
          revision: 0,
          id: 'intent-2',
          modelId: 'gamma',
        },
      }),
    });
    rerender({ conn: withBoundary(2, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('drops a queued pick when the session changes', () => {
    const { rerender, onConfirmed, track } = setup();
    track();
    rerender({ conn: connection({ sessionId: 'session-2' }) });
    rerender({ conn: withBoundary(3, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('confirms an immediate non-queued selection', () => {
    const { result, onConfirmed } = setup();
    expect(result.current.resolve('session-1', undefined, {}, 'beta')).toBe(
      false,
    );
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('confirms after the pending clear event that precedes model_switched', () => {
    const { rerender, onConfirmed, track } = setup();
    track();
    rerender({ conn: withBoundary(2) });
    expect(onConfirmed).not.toHaveBeenCalled();
    rerender({ conn: withBoundary(2, { currentModel: 'beta' }) });
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('drops a queued pick when another pending intent replaces it', () => {
    const { rerender, onConfirmed, track } = setup();
    track();
    rerender({
      conn: connection({
        modelBoundary: {
          ...boundary,
          revision: 2,
          id: 'intent-2',
          modelId: 'gamma',
        },
      }),
    });
    rerender({ conn: withBoundary(3, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('drops a queued pick when the model switches to another model', () => {
    const { rerender, onConfirmed, track } = setup();
    track();
    rerender({ conn: withBoundary(2) });
    rerender({ conn: withBoundary(2, { currentModel: 'gamma' }) });
    rerender({ conn: withBoundary(4, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('keeps a still-pending queued pick across a late model switch', () => {
    const { rerender, onConfirmed, track } = setup();
    track();
    rerender({ conn: connection({ currentModel: 'gamma' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
    rerender({ conn: withBoundary(2, { currentModel: 'beta' }) });
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('drops an abandoned pending pick after the clear grace window', () => {
    vi.useFakeTimers();
    const { rerender, onConfirmed, track } = setup();
    track();
    rerender({ conn: withBoundary(2) });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    rerender({ conn: withBoundary(3, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });
});
