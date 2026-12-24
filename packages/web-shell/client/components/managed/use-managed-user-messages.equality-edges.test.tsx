// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed-agent-provider';
import {
  useManagedUserMessages,
  valuesEqual,
  type ManagedUserMessageSnapshot,
} from './use-managed-user-messages';

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
}

function makeProvider(
  query: () => Promise<ManagedUserMessageSnapshot>,
  command: (...args: unknown[]) => Promise<unknown>,
): ManagedAgentProvider {
  return {
    storageKey: 'scope',
    userMessages: { query, command },
  } as unknown as ManagedAgentProvider;
}

const EMPTY: ManagedUserMessageSnapshot = { paused: false, messages: [] };

function queued(text: string): ManagedUserMessageSnapshot {
  return {
    paused: false,
    messages: [
      {
        id: 'm1',
        sequence: 1,
        revision: 1,
        state: 'queued',
        input: [{ type: 'text', text }],
      },
    ],
  };
}

describe('valuesEqual deeper structural edges', () => {
  it('rejects nested arrays of differing length or order at depth 2+', () => {
    expect(valuesEqual({ a: { b: [1, 2] } }, { a: { b: [1, 2, 3] } })).toBe(
      false,
    );
    expect(valuesEqual({ a: { b: [1, 2, 3] } }, { a: { b: [1, 2] } })).toBe(
      false,
    );
    expect(
      valuesEqual(
        { a: { b: [{ x: 1 }, { y: 2 }] } },
        { a: { b: [{ y: 2 }, { x: 1 }] } },
      ),
    ).toBe(false);
    expect(
      valuesEqual(
        { a: [[1, 2], [3]] },
        {
          a: [
            [1, 2],
            [3, 4],
          ],
        },
      ),
    ).toBe(false);
    // Equal nested arrays in distinct objects still compare equal.
    expect(
      valuesEqual(
        { a: { b: [1, { c: [2, 3] }] } },
        { a: { b: [1, { c: [2, 3] }] } },
      ),
    ).toBe(true);
  });

  it('treats an extra key whose value is undefined as absent at depth 2 and 3, but not a defined one', () => {
    expect(valuesEqual({ a: { b: 1, z: undefined } }, { a: { b: 1 } })).toBe(
      true,
    );
    expect(valuesEqual({ a: { b: 1 } }, { a: { b: 1, z: undefined } })).toBe(
      true,
    );
    expect(
      valuesEqual({ a: { b: { c: 1, z: undefined } } }, { a: { b: { c: 1 } } }),
    ).toBe(true);
    expect(
      valuesEqual({ a: { b: { c: 1 } } }, { a: { b: { c: 1, z: undefined } } }),
    ).toBe(true);
    // A defined extra key at any depth is a real difference.
    expect(valuesEqual({ a: { b: 1 } }, { a: { b: 1, z: 0 } })).toBe(false);
    expect(valuesEqual({ a: { b: 1 } }, { a: { b: 1, z: null } })).toBe(false);
    expect(
      valuesEqual({ a: { b: { c: 1 } } }, { a: { b: { c: 1, z: false } } }),
    ).toBe(false);
    // An explicit undefined on one side does not excuse a differing value.
    expect(valuesEqual({ a: { b: 1, z: undefined } }, { a: { b: 2 } })).toBe(
      false,
    );
  });

  it('never equates an array with an object, including numeric-key lookalikes', () => {
    expect(valuesEqual([], {})).toBe(false);
    expect(valuesEqual({}, [])).toBe(false);
    expect(valuesEqual({ a: [] }, { a: {} })).toBe(false);
    expect(valuesEqual({ a: {} }, { a: [] })).toBe(false);
    expect(valuesEqual({ 0: 'a', 1: 'b' }, ['a', 'b'])).toBe(false);
    expect(valuesEqual(['a', 'b'], { 0: 'a', 1: 'b' })).toBe(false);
    expect(valuesEqual({ a: [1] }, { a: { 0: 1 } })).toBe(false);
    expect(valuesEqual([1, 2], { 0: 1, 1: 2, length: 2 })).toBe(false);
  });

  it('distinguishes nested null from an absent key and compares deep JSON clones equal', () => {
    expect(valuesEqual({ a: { b: null } }, { a: {} })).toBe(false);
    expect(valuesEqual({ a: {} }, { a: { b: null } })).toBe(false);
    const snapshot = queued('deep value');
    expect(valuesEqual(snapshot, JSON.parse(JSON.stringify(snapshot)))).toBe(
      true,
    );
    const changed = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
    changed.messages[0]!.input[0]!.text = 'other value';
    expect(valuesEqual(snapshot, changed)).toBe(false);
  });
});

describe('useManagedUserMessages deep-equality gating and command error lifecycle', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentHidden(false);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setDocumentHidden(false);
    vi.useRealTimers();
  });

  it('renders a poll whose only change is three levels deep instead of swallowing it as unchanged', async () => {
    let current = queued('original text');
    const query = vi.fn(
      async (): Promise<ManagedUserMessageSnapshot> =>
        JSON.parse(JSON.stringify(current)) as ManagedUserMessageSnapshot,
    );
    const provider = makeProvider(query, vi.fn().mockResolvedValue(EMPTY));

    let renderCount = 0;
    let latest!: ReturnType<typeof useManagedUserMessages>;
    function Harness() {
      renderCount += 1;
      latest = useManagedUserMessages(provider, 'session-1');
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await vi.advanceTimersByTimeAsync(0);
    });
    const firstSnapshot = latest.snapshot;
    const rendersAfterInitial = renderCount;
    expect(firstSnapshot?.messages[0]?.input[0]?.text).toBe('original text');

    // Equal clone: no render, same reference.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(renderCount).toBe(rendersAfterInitial);
    expect(latest.snapshot).toBe(firstSnapshot);

    // Change only messages[0].input[0].text (depth 3): must render.
    current = queued('changed text');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(renderCount).toBe(rendersAfterInitial + 1);
    expect(latest.snapshot).not.toBe(firstSnapshot);
    expect(latest.snapshot?.messages[0]?.input[0]?.text).toBe('changed text');
  });

  it('keeps a command error while the queue read keeps failing and clears it on the first successful equal-snapshot poll', async () => {
    let failQuery = false;
    const query = vi.fn(async (): Promise<ManagedUserMessageSnapshot> => {
      if (failQuery) throw new Error('offline');
      return JSON.parse(JSON.stringify(EMPTY)) as ManagedUserMessageSnapshot;
    });
    const command = vi.fn().mockRejectedValue(new Error('submit rejected'));
    const provider = makeProvider(query, command);

    let latest!: ReturnType<typeof useManagedUserMessages>;
    function Harness() {
      latest = useManagedUserMessages(provider, 'session-1');
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest.error).toBeUndefined();

    failQuery = true;
    await act(async () => {
      await expect(latest.command({ action: 'resume' })).rejects.toThrow(
        'submit rejected',
      );
    });
    expect(latest.error).toBe('submit rejected');

    // Still offline: the error must not be prematurely cleared by a poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_100);
    });
    expect(latest.error).toBe('submit rejected');

    // Network heals and the poll returns an equal snapshot: the error clears.
    failQuery = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(latest.error).toBeUndefined();
    expect(latest.snapshot).toEqual(EMPTY);
  });

  it('does not leave a stuck error when the follow-up refresh after a failed command succeeds', async () => {
    const query = vi.fn(
      async (): Promise<ManagedUserMessageSnapshot> =>
        JSON.parse(JSON.stringify(EMPTY)) as ManagedUserMessageSnapshot,
    );
    const command = vi.fn().mockRejectedValue(new Error('conflict'));
    const provider = makeProvider(query, command);

    let latest!: ReturnType<typeof useManagedUserMessages>;
    function Harness() {
      latest = useManagedUserMessages(provider, 'session-1');
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await expect(latest.command({ action: 'pause' })).rejects.toThrow(
        'conflict',
      );
    });
    // The authoritative queue read succeeded, so no stale banner survives.
    expect(latest.error).toBeUndefined();
    expect(latest.snapshot).toEqual(EMPTY);
  });

  it('never writes an in-flight command error into the session switched to before it rejected', async () => {
    const snapshots: Record<string, ManagedUserMessageSnapshot> = {
      'session-1': queued('A work'),
      'session-2': queued('B work'),
    };
    const query = vi.fn(
      async (sessionId: string): Promise<ManagedUserMessageSnapshot> =>
        JSON.parse(
          JSON.stringify(snapshots[sessionId] ?? EMPTY),
        ) as ManagedUserMessageSnapshot,
    );
    let rejectCommand: ((error: Error) => void) | undefined;
    const command = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCommand = reject;
        }),
    );
    const provider = makeProvider(
      query as unknown as () => Promise<ManagedUserMessageSnapshot>,
      command,
    );

    let latest!: ReturnType<typeof useManagedUserMessages>;
    function Harness({ sessionId }: { sessionId: string }) {
      latest = useManagedUserMessages(provider, sessionId);
      return null;
    }

    await act(async () => {
      root.render(<Harness sessionId="session-1" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest.snapshot?.messages[0]?.input[0]?.text).toBe('A work');

    let rejected = false;
    await act(async () => {
      void latest.command({ action: 'resume' }).catch(() => {
        rejected = true;
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(command).toHaveBeenCalledTimes(1);

    // Switch to B while A's command is still in flight.
    await act(async () => {
      root.render(<Harness sessionId="session-2" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    const bSnapshot = latest.snapshot;
    expect(bSnapshot?.messages[0]?.input[0]?.text).toBe('B work');
    expect(latest.error).toBeUndefined();

    await act(async () => {
      rejectCommand?.(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rejected).toBe(true);
    expect(latest.error).toBeUndefined();
    expect(latest.snapshot).toBe(bSnapshot);
    expect(latest.snapshot?.messages[0]?.input[0]?.text).toBe('B work');
  });

  it('does not resurrect a command error when switching away and back to the same session', async () => {
    let failQuery = false;
    const query = vi.fn(async (): Promise<ManagedUserMessageSnapshot> => {
      if (failQuery) throw new Error('offline');
      return JSON.parse(JSON.stringify(EMPTY)) as ManagedUserMessageSnapshot;
    });
    const command = vi.fn().mockRejectedValue(new Error('submit rejected'));
    const provider = makeProvider(query, command);

    let latest!: ReturnType<typeof useManagedUserMessages>;
    function Harness({ sessionId }: { sessionId?: string }) {
      latest = useManagedUserMessages(provider, sessionId);
      return null;
    }

    await act(async () => {
      root.render(<Harness sessionId="session-1" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    failQuery = true;
    await act(async () => {
      await expect(latest.command({ action: 'resume' })).rejects.toThrow(
        'submit rejected',
      );
    });
    expect(latest.error).toBe('submit rejected');

    failQuery = false;
    await act(async () => {
      root.render(<Harness sessionId="session-2" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest.error).toBeUndefined();

    await act(async () => {
      root.render(<Harness sessionId="session-1" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest.error).toBeUndefined();
    expect(latest.snapshot).toEqual(EMPTY);
  });
});
