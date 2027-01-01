/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushReact } from '../../test/reactHarness';
import type { ManagedAgentProvider } from './managed-agent-provider';
import {
  readManagedWorkspaceOrder,
  useManagedWorkspaceOrder,
  writeManagedWorkspaceOrder,
} from './use-managed-workspace-order';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('useManagedWorkspaceOrder', () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: ReturnType<typeof useManagedWorkspaceOrder>;
  let getOrder: ReturnType<typeof vi.fn>;
  let setOrder: ReturnType<typeof vi.fn>;
  let onError: ReturnType<typeof vi.fn>;

  function renderHook(
    options: {
      scope?: string;
      serverSupported?: boolean;
      withBinding?: boolean;
      revision?: number;
    } = {},
  ) {
    const workspaceBinding =
      options.withBinding === false
        ? undefined
        : ({
            getOrder,
            setOrder,
          } as unknown as ManagedAgentProvider['workspaceBinding']);
    function Harness({ revision }: { revision: number }) {
      current = useManagedWorkspaceOrder({
        workspaceBinding,
        clientId: 'client-1',
        scope: options.scope ?? 'managed:default',
        serverSupported: options.serverSupported ?? true,
        revision,
        onError,
      });
      return null;
    }
    const rerender = (revision: number) =>
      act(() => root.render(<Harness revision={revision} />));
    rerender(options.revision ?? 0);
    return { rerender };
  }

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    getOrder = vi.fn().mockResolvedValue(['ws-b', 'ws-a']);
    setOrder = vi
      .fn()
      .mockImplementation((ids: readonly string[]) =>
        Promise.resolve([...ids]),
      );
    onError = vi.fn();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('loads and persists server-backed order without writing localStorage', async () => {
    writeManagedWorkspaceOrder('managed:default', ['ws-stale']);
    renderHook({ serverSupported: true });
    expect(current.canReorder).toBe(false);
    await flushReact();
    expect(current.order).toEqual(['ws-b', 'ws-a']);
    expect(current.canReorder).toBe(true);

    await act(async () => {
      await current.saveOrder(['ws-a', 'ws-b']);
    });
    expect(setOrder).toHaveBeenCalledWith(['ws-a', 'ws-b'], {
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    });
    expect(current.order).toEqual(['ws-a', 'ws-b']);
    expect(readManagedWorkspaceOrder('managed:default')).toEqual(['ws-stale']);
  });

  it('serializes rapid writes and does not flash back on earlier responses', async () => {
    const first = deferred<string[]>();
    const second = deferred<string[]>();
    setOrder
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    renderHook({ serverSupported: true });
    await flushReact();

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = current.saveOrder(['ws-a', 'ws-b']);
      p2 = current.saveOrder(['ws-c', 'ws-a', 'ws-b']);
    });
    expect(current.order).toEqual(['ws-c', 'ws-a', 'ws-b']);
    await act(async () => {
      first.resolve(['ws-a', 'ws-b']);
      expect(await p1).toBe(true);
    });
    // Earlier response must not overwrite the newer optimistic order.
    expect(current.order).toEqual(['ws-c', 'ws-a', 'ws-b']);
    await act(async () => {
      second.resolve(['ws-c', 'ws-a', 'ws-b']);
      expect(await p2).toBe(true);
    });
    expect(current.order).toEqual(['ws-c', 'ws-a', 'ws-b']);
  });

  it('rolls back and reports error when server save fails', async () => {
    setOrder.mockRejectedValueOnce(new Error('network error'));
    renderHook({ serverSupported: true });
    await flushReact();

    await act(async () => {
      await expect(current.saveOrder(['ws-a', 'ws-b'])).rejects.toThrow(
        'network error',
      );
    });
    expect(current.order).toEqual(['ws-b', 'ws-a']);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('blocks reordering after an initial server read failure', async () => {
    getOrder.mockRejectedValueOnce(new Error('offline'));
    renderHook({ serverSupported: true });
    await flushReact();
    expect(current.canReorder).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
    await act(async () => {
      expect(await current.saveOrder(['ws-a'])).toBe(false);
    });
    expect(setOrder).not.toHaveBeenCalled();
  });

  it('retries a failed read when the host bumps the revision', async () => {
    getOrder.mockRejectedValueOnce(new Error('offline'));
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();
    expect(current.canReorder).toBe(false);

    getOrder.mockResolvedValueOnce(['ws-b', 'ws-a']);
    rerender(1);
    await flushReact();
    expect(getOrder).toHaveBeenCalledTimes(2);
    expect(current.order).toEqual(['ws-b', 'ws-a']);
    expect(current.canReorder).toBe(true);
  });

  it('drops a retry read that resolves after a save commits', async () => {
    const retry = deferred<string[]>();
    setOrder.mockResolvedValueOnce(['ws-c', 'ws-a', 'ws-b']);
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();

    getOrder.mockReturnValueOnce(retry.promise);
    rerender(1);
    await act(async () => {
      await current.saveOrder(['ws-c', 'ws-a', 'ws-b']);
    });
    expect(current.order).toEqual(['ws-c', 'ws-a', 'ws-b']);

    await act(async () => {
      retry.resolve(['ws-b', 'ws-a']);
    });
    expect(current.order).toEqual(['ws-c', 'ws-a', 'ws-b']);
  });

  it('does not abort an in-flight save when the host bumps the revision', async () => {
    const pending = deferred<string[]>();
    setOrder.mockReturnValueOnce(pending.promise);
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();

    let saving!: Promise<boolean>;
    act(() => {
      saving = current.saveOrder(['ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const saveSignal = setOrder.mock.calls[0]![1]!.signal as AbortSignal;
    rerender(1);
    await flushReact();
    expect(saveSignal.aborted).toBe(false);

    await act(async () => {
      pending.resolve(['ws-a', 'ws-b']);
      await saving;
    });
    expect(current.order).toEqual(['ws-a', 'ws-b']);
  });

  it('keeps the loaded order and drag enabled while a revision retry reads', async () => {
    const retry = deferred<string[]>();
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();
    expect(current.order).toEqual(['ws-b', 'ws-a']);

    getOrder.mockReturnValueOnce(retry.promise);
    rerender(1);
    expect(current.order).toEqual(['ws-b', 'ws-a']);
    expect(current.canReorder).toBe(true);

    await act(async () => {
      retry.resolve(['ws-a', 'ws-b']);
    });
    expect(current.order).toEqual(['ws-a', 'ws-b']);
    expect(current.canReorder).toBe(true);
  });

  it('keeps the loaded order when a revision retry fails', async () => {
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();
    expect(current.order).toEqual(['ws-b', 'ws-a']);

    getOrder.mockRejectedValueOnce(new Error('offline again'));
    rerender(1);
    await flushReact();
    expect(current.order).toEqual(['ws-b', 'ws-a']);
    expect(current.canReorder).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('does not let a retry read overwrite a save issued while it was pending', async () => {
    const retry = deferred<string[]>();
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();

    getOrder.mockReturnValueOnce(retry.promise);
    rerender(1);
    await act(async () => {
      await current.saveOrder(['ws-a', 'ws-b']);
    });
    expect(current.order).toEqual(['ws-a', 'ws-b']);

    await act(async () => {
      retry.resolve(['ws-b', 'ws-a']);
    });
    expect(current.order).toEqual(['ws-a', 'ws-b']);
  });

  it('falls back to localStorage when the server does not advertise workspaceOrder', async () => {
    writeManagedWorkspaceOrder('managed:legacy', ['ws-z', 'ws-a']);
    renderHook({ scope: 'managed:legacy', serverSupported: false });
    expect(getOrder).not.toHaveBeenCalled();
    expect(current.canReorder).toBe(true);
    expect(current.order).toEqual(['ws-z', 'ws-a']);

    await act(async () => {
      await current.saveOrder(['ws-a', 'ws-z']);
    });
    expect(setOrder).not.toHaveBeenCalled();
    expect(readManagedWorkspaceOrder('managed:legacy')).toEqual([
      'ws-a',
      'ws-z',
    ]);
  });
});
