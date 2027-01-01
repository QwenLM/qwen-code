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

interface HarnessProps {
  workspaceBinding: ManagedAgentProvider['workspaceBinding'];
  scope: string;
  serverSupported: boolean | undefined;
  revision: number;
  onError: (error: unknown) => void;
  onUpdate: (value: ReturnType<typeof useManagedWorkspaceOrder>) => void;
}

function HookHarness({
  workspaceBinding,
  scope,
  serverSupported,
  revision,
  onError,
  onUpdate,
}: HarnessProps) {
  onUpdate(
    useManagedWorkspaceOrder({
      workspaceBinding,
      clientId: 'client-1',
      scope,
      serverSupported,
      revision,
      onError,
    }),
  );
  return null;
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
    let activeOptions = { ...options };
    const mount = (next: Partial<typeof options> = {}) => {
      activeOptions = { ...activeOptions, ...next };
      act(() =>
        root.render(
          <HookHarness
            workspaceBinding={workspaceBinding}
            scope={activeOptions.scope ?? 'managed:default'}
            serverSupported={activeOptions.serverSupported ?? true}
            revision={activeOptions.revision ?? 0}
            onError={onError}
            onUpdate={(value) => {
              current = value;
            }}
          />,
        ),
      );
    };
    mount();
    return {
      rerender: (revision: number) => mount({ revision }),
      update: mount,
    };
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

  it('keeps in-flight saves serialized and rolls back to committed order across a revision bump', async () => {
    const first = deferred<string[]>();
    const second = deferred<string[]>();
    setOrder
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();
    expect(current.order).toEqual(['ws-b', 'ws-a']);

    let save1!: Promise<boolean>;
    act(() => {
      save1 = current.saveOrder(['ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const save1Signal = setOrder.mock.calls[0]![1]!.signal as AbortSignal;

    // A revision bump while saving must neither abort save1, nor flash back
    // to stale getOrder data, nor break serialization for a subsequent save.
    getOrder.mockRejectedValueOnce(new Error('refresh 503'));
    rerender(1);
    await flushReact();
    expect(save1Signal.aborted).toBe(false);
    expect(current.order).toEqual(['ws-a', 'ws-b']);
    expect(onError).not.toHaveBeenCalled();

    let save2!: Promise<boolean>;
    act(() => {
      save2 = current.saveOrder(['ws-c', 'ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });
    // save2 must wait for save1 instead of firing concurrently.
    expect(setOrder).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.reject(new Error('save1 failed'));
      await expect(save1).rejects.toThrow('save1 failed');
    });
    // After save1 fails, save2 starts; when save2 also fails, order must roll
    // back to the true committed baseline ['ws-b', 'ws-a'], not the uncommitted
    // optimistic order from save1.
    expect(setOrder).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.reject(new Error('save2 failed'));
      await expect(save2).rejects.toThrow('save2 failed');
    });
    expect(current.order).toEqual(['ws-b', 'ws-a']);
    // The deferred refresh runs once the save chain settles; its injected
    // failure is reported after save2's failure.
    expect(getOrder).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('re-reads the restored order after an in-flight save settles', async () => {
    const save = deferred<string[]>();
    setOrder.mockReturnValueOnce(save.promise);
    getOrder
      .mockResolvedValueOnce(['ws-b', 'ws-a'])
      .mockResolvedValueOnce(['ws-restored', 'ws-b', 'ws-a']);
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();
    expect(current.order).toEqual(['ws-b', 'ws-a']);

    let saving!: Promise<boolean>;
    act(() => {
      saving = current.saveOrder(['ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // The restore refresh lands while the save is in flight and must not race it.
    rerender(1);
    await flushReact();
    expect(getOrder).toHaveBeenCalledTimes(1);

    await act(async () => {
      save.resolve(['ws-a', 'ws-b']);
      await saving;
    });
    await flushReact();
    expect(getOrder).toHaveBeenCalledTimes(2);
    expect(current.order).toEqual(['ws-restored', 'ws-b', 'ws-a']);
  });

  it('defers the retry read again when a new save starts before it lands', async () => {
    const save1 = deferred<string[]>();
    const retry = deferred<string[]>();
    const finalRead = deferred<string[]>();
    setOrder
      .mockReturnValueOnce(save1.promise)
      .mockResolvedValueOnce(['ws-c', 'ws-a', 'ws-b']);
    getOrder
      .mockResolvedValueOnce(['ws-b', 'ws-a'])
      .mockReturnValueOnce(retry.promise)
      .mockReturnValueOnce(finalRead.promise);
    const { rerender } = renderHook({ serverSupported: true, revision: 0 });
    await flushReact();

    let saving1!: Promise<boolean>;
    act(() => {
      saving1 = current.saveOrder(['ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });
    rerender(1);
    await flushReact();
    expect(getOrder).toHaveBeenCalledTimes(1);

    await act(async () => {
      save1.resolve(['ws-a', 'ws-b']);
      await saving1;
    });
    await flushReact();
    expect(getOrder).toHaveBeenCalledTimes(2);

    let saving2!: Promise<boolean>;
    act(() => {
      saving2 = current.saveOrder(['ws-c', 'ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // The retry read lands after save2 started: its result is stale and the
    // restored rank must be read once more instead of being dropped.
    await act(async () => {
      retry.resolve(['ws-restored', 'ws-a', 'ws-b']);
      await Promise.resolve();
    });
    await flushReact();
    expect(current.order).toEqual(['ws-c', 'ws-a', 'ws-b']);

    await act(async () => {
      await saving2;
    });
    await flushReact();
    expect(getOrder).toHaveBeenCalledTimes(3);
    expect(current.order).toEqual(['ws-c', 'ws-a', 'ws-b']);

    await act(async () => {
      finalRead.resolve(['ws-restored', 'ws-c', 'ws-a', 'ws-b']);
    });
    await flushReact();
    expect(current.order).toEqual(['ws-restored', 'ws-c', 'ws-a', 'ws-b']);
  });

  it('aborts an old-source save synchronously on same-instance scope switch before the new read starts', async () => {
    const oldSave = deferred<string[]>();
    const newRead = deferred<string[]>();
    setOrder.mockReturnValueOnce(oldSave.promise);
    const { update } = renderHook({
      scope: 'managed:scope-a',
      serverSupported: true,
    });
    await flushReact();

    let saving!: Promise<boolean>;
    act(() => {
      saving = current.saveOrder(['ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const oldSignal = setOrder.mock.calls[0]![1]!.signal as AbortSignal;

    // Observe oldSignal.aborted INSIDE the new getOrder call (which runs during
    // useLayoutEffect, before any passive useEffect cleanup would run).
    let abortedBeforeNewRead = false;
    getOrder.mockImplementationOnce(() => {
      abortedBeforeNewRead = oldSignal.aborted;
      oldSave.resolve(['ws-a', 'ws-b']);
      return newRead.promise;
    });
    update({ scope: 'managed:scope-b' });
    expect(abortedBeforeNewRead).toBe(true);
    expect(oldSignal.aborted).toBe(true);
    await act(async () => {
      expect(await saving).toBe(false);
    });
    await act(async () => {
      newRead.resolve(['ws-new-1', 'ws-new-2']);
      await Promise.resolve();
    });
    expect(current.scope).toBe('managed:scope-b');
    expect(current.canReorder).toBe(true);
    expect(current.order).toEqual(['ws-new-1', 'ws-new-2']);
  });

  it('aborts an in-flight save on unmount so late settlement cannot report errors', async () => {
    const pending = deferred<string[]>();
    setOrder.mockReturnValueOnce(pending.promise);
    renderHook({ scope: 'managed:unmount', serverSupported: true });
    await flushReact();

    let saving!: Promise<boolean>;
    act(() => {
      saving = current.saveOrder(['ws-a', 'ws-b']);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const saveSignal = setOrder.mock.calls[0]![1]!.signal as AbortSignal;
    act(() => root.unmount());
    expect(saveSignal.aborted).toBe(true);
    await act(async () => {
      pending.reject(new Error('late error after unmount'));
      expect(await saving).toBe(false);
    });
    expect(onError).not.toHaveBeenCalled();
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
