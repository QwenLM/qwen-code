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

function withBoundary(
  revision: number,
  overrides: Partial<ConfirmationConnection> = {},
): ConfirmationConnection {
  return connection({
    modelBoundary: { sessionId: 'session-1', revision },
    ...overrides,
  });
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

function setup() {
  const onConfirmed = vi.fn();
  const hook = renderHook(
    ({ conn }) => useQueuedModelConfirmation(conn, onConfirmed),
    { initialProps: { conn: connection() } },
  );
  const track = () =>
    act(() => {
      hook.result.current.resolve('session-1', undefined, queuedResult, 'beta');
    });
  return { onConfirmed, ...hook, track };
}

describe('useQueuedModelConfirmation', () => {
  afterEach(cleanup);

  it('confirms a queued pick once the model switches', () => {
    const { result, rerender, onConfirmed } = setup();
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
    rerender({ conn: withBoundary(2, { currentModel: 'beta' }) });
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('does not confirm a cancelled queued pick', () => {
    const { result, rerender, onConfirmed, track } = setup();
    track();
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
    rerender({ conn: withBoundary(3, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('confirms an immediate non-queued selection', () => {
    const { result, onConfirmed } = setup();
    let queued = true;
    act(() => {
      queued = result.current.resolve('session-1', undefined, {}, 'beta');
    });
    expect(queued).toBe(false);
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
          sessionId: 'session-1',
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
    rerender({ conn: withBoundary(3, { currentModel: 'gamma' }) });
    rerender({ conn: withBoundary(4, { currentModel: 'beta' }) });
    expect(onConfirmed).not.toHaveBeenCalled();
  });
});
