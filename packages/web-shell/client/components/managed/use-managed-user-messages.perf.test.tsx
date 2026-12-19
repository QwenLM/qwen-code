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
  command = vi.fn().mockResolvedValue({ paused: false, messages: [] }),
): ManagedAgentProvider {
  return {
    storageKey: 'scope',
    userMessages: { query, command },
  } as unknown as ManagedAgentProvider;
}

describe('useManagedUserMessages polling and render bailout', () => {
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

  it('pauses polling while document.hidden is true and resumes immediately on visibilitychange', async () => {
    const query = vi.fn(
      async (): Promise<ManagedUserMessageSnapshot> => ({
        paused: false,
        messages: [],
      }),
    );
    const provider = makeProvider(query);

    function Harness() {
      useManagedUserMessages(provider, 'session-1');
      return null;
    }

    setDocumentHidden(true);
    await act(async () => {
      root.render(<Harness />);
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(query).not.toHaveBeenCalled();

    // Tab becomes visible: polls immediately.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(query).toHaveBeenCalledTimes(1);

    // Hide tab again: polling pauses completely.
    setDocumentHidden(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(query).toHaveBeenCalledTimes(1);

    // Visible again: polls immediately.
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('skips redundant state updates when incoming snapshots are value-equal and re-renders on actual changes', async () => {
    let currentSnapshot: ManagedUserMessageSnapshot = {
      paused: false,
      messages: [
        {
          id: 'm1',
          sequence: 1,
          revision: 1,
          state: 'queued',
          input: [{ type: 'text', text: 'follow up' }],
        },
      ],
    };
    // Return a brand-new deep-cloned object on every poll to simulate JSON fetch responses.
    const query = vi.fn(
      async (): Promise<ManagedUserMessageSnapshot> =>
        JSON.parse(
          JSON.stringify(currentSnapshot),
        ) as ManagedUserMessageSnapshot,
    );
    const provider = makeProvider(query);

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
    const firstSnapshotRef = latest.snapshot;
    const rendersAfterInitial = renderCount;
    expect(query).toHaveBeenCalledTimes(1);

    // Three more 1s active polls return identical values: zero additional renders, same snapshot ref.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(query.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(renderCount).toBe(rendersAfterInitial);
    expect(latest.snapshot).toBe(firstSnapshotRef);

    // Mutate item revision: next poll triggers a render with the updated snapshot.
    currentSnapshot = {
      paused: false,
      messages: [
        {
          id: 'm1',
          sequence: 1,
          revision: 2,
          state: 'claimed',
          input: [{ type: 'text', text: 'follow up' }],
          turnId: 'turn-2',
        },
      ],
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(renderCount).toBe(rendersAfterInitial + 1);
    expect(latest.snapshot).not.toBe(firstSnapshotRef);
    expect(latest.snapshot?.messages[0]).toMatchObject({
      revision: 2,
      state: 'claimed',
      turnId: 'turn-2',
    });
  });

  it('uses 5s idle backoff when empty and switches back to 1s immediately when a refresh observes queued work', async () => {
    let currentSnapshot: ManagedUserMessageSnapshot = {
      paused: false,
      messages: [],
    };
    const query = vi.fn(
      async (): Promise<ManagedUserMessageSnapshot> =>
        JSON.parse(
          JSON.stringify(currentSnapshot),
        ) as ManagedUserMessageSnapshot,
    );
    const provider = makeProvider(query);

    let latest!: ReturnType<typeof useManagedUserMessages>;
    function Harness() {
      latest = useManagedUserMessages(provider, 'session-1');
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(query).toHaveBeenCalledTimes(1);

    // Empty + unpaused backs off to 5s: no poll at 4s, polls at 5s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(query).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(query).toHaveBeenCalledTimes(2);

    // Explicit refresh sees a queued message: cadence immediately shifts to 1s.
    currentSnapshot = {
      paused: false,
      messages: [
        {
          id: 'm2',
          sequence: 2,
          revision: 1,
          state: 'queued',
          input: [{ type: 'text', text: 'queued now' }],
        },
      ],
    };
    await act(async () => {
      await latest.refresh();
    });
    expect(query).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('clears a retained command error when switching away and back to the same session with an equal snapshot', async () => {
    let failQuery = false;
    const query = vi.fn(async (): Promise<ManagedUserMessageSnapshot> => {
      if (failQuery) throw new Error('offline');
      return { paused: false, messages: [] };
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
    expect(latest.error).toBeUndefined();

    // Command fails and its follow-up refresh also fails, leaving error set on session-1.
    failQuery = true;
    await act(async () => {
      await expect(latest.command({ action: 'resume' })).rejects.toThrow(
        'submit rejected',
      );
    });
    expect(latest.error).toBe('submit rejected');

    // Switch away to no session, then return to session-1 once network heals.
    await act(async () => {
      root.render(<Harness sessionId={undefined} />);
    });
    failQuery = false;
    await act(async () => {
      root.render(<Harness sessionId="session-1" />);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest.error).toBeUndefined();
  });
});

describe('valuesEqual', () => {
  it('treats explicit undefined optional fields and omitted keys as equal without leaking prototype keys', () => {
    expect(valuesEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(valuesEqual({ a: 1 }, { a: 1, b: undefined })).toBe(true);
    expect(valuesEqual({ toString: undefined }, {})).toBe(true);
    expect(valuesEqual({}, { toString: undefined })).toBe(true);
    expect(valuesEqual({ a: 1, b: null }, { a: 1 })).toBe(false);
    expect(valuesEqual({ a: 1, b: 2 }, { a: 1 })).toBe(false);
    expect(valuesEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it('compares nested objects, arrays, and special primitives accurately', () => {
    expect(
      valuesEqual(
        { nested: { list: [1, { x: 'ok' }], flag: true } },
        { nested: { list: [1, { x: 'ok' }], flag: true } },
      ),
    ).toBe(true);
    expect(
      valuesEqual(
        { nested: { list: [1, { x: 'ok' }] } },
        { nested: { list: [1, { x: 'changed' }] } },
      ),
    ).toBe(false);
    expect(valuesEqual([1, undefined], [1])).toBe(false);
    expect(valuesEqual(Number.NaN, Number.NaN)).toBe(true);
    expect(valuesEqual([], {})).toBe(false);
  });
});
