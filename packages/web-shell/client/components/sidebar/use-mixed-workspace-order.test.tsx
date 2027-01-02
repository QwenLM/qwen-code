/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSidebarWorkspaceOrder } from '../managed/managed-sidebar-bridge';
import { useMixedWorkspaceOrder } from './use-mixed-workspace-order';

const LOCAL_A = 'local:/a';
const LOCAL_B = 'local:/b';
const MANAGED_1 = 'managed:m1';
const MANAGED_2 = 'managed:m2';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('useMixedWorkspaceOrder', () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: ReturnType<typeof useMixedWorkspaceOrder>;
  let saveLocal: ReturnType<typeof vi.fn>;
  let managedHandle: ManagedSidebarWorkspaceOrder;

  function render(
    options: {
      withManaged?: boolean;
      withHandle?: boolean;
      localCanReorder?: boolean;
      scope?: string;
    } = {},
  ) {
    const hasManaged = options.withManaged ?? true;
    const hasHandle = options.withHandle ?? hasManaged;
    function Harness({ scope }: { scope: string }) {
      current = useMixedWorkspaceOrder({
        scope,
        hasManagedSource: hasManaged,
        localCanReorder: options.localCanReorder ?? true,
        saveLocalOrder: saveLocal,
        managedOrderHandle: hasHandle ? managedHandle : undefined,
        onError,
      });
      return null;
    }
    const rerender = (scope: string) =>
      act(() => root.render(<Harness scope={scope} />));
    rerender(options.scope ?? 'https://daemon.example');
    return { rerender };
  }

  const onError = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onError.mockReset();
    saveLocal = vi.fn(async () => true);
    managedHandle = {
      scope: 'managed:product',
      order: ['m2', 'm1'],
      ready: true,
      canReorder: true,
      saveOrder: vi.fn(async () => true),
    };
    vi.spyOn(Storage.prototype, 'setItem');
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function storedSlots(): string[] {
    const keys = Object.keys(localStorage).filter((key) =>
      key.includes('mixed-workspace-slots'),
    );
    return keys.map((key) => localStorage.getItem(key)!);
  }

  it('writes no server order when a move only changes source interleaving', async () => {
    render();
    const before = [LOCAL_A, MANAGED_1, MANAGED_2];
    const next = [MANAGED_1, LOCAL_A, MANAGED_2];

    await act(async () => {
      await current.saveOrder(before, next, LOCAL_A);
    });

    expect(saveLocal).not.toHaveBeenCalled();
    expect(managedHandle.saveOrder).not.toHaveBeenCalled();
    expect(current.slots).toEqual(['managed', 'local', 'managed']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('persists only the moved source when its relative order changes', async () => {
    render();
    const before = [LOCAL_A, MANAGED_2, MANAGED_1];
    const next = [LOCAL_A, MANAGED_1, MANAGED_2];

    await act(async () => {
      await current.saveOrder(before, next, MANAGED_1);
    });

    expect(managedHandle.saveOrder).toHaveBeenCalledWith([
      MANAGED_1.slice('managed:'.length),
      MANAGED_2.slice('managed:'.length),
    ]);
    expect(saveLocal).not.toHaveBeenCalled();
    // A same-source move keeps the saved source layout untouched.
    expect(current.slots).toEqual([]);
  });

  it('keeps the previous slots and reports the error when the managed save fails', async () => {
    const failure = new Error('server down');
    vi.mocked(managedHandle.saveOrder).mockRejectedValueOnce(failure);
    render();
    const before = [LOCAL_A, MANAGED_2, MANAGED_1];
    const next = [LOCAL_A, MANAGED_1, MANAGED_2];

    await act(async () => {
      await current.saveOrder(before, next, MANAGED_1);
    });

    expect(onError).toHaveBeenCalledWith(failure);
    expect(current.slots).toEqual([]);
    expect(
      Object.keys(localStorage).filter((key) =>
        key.includes('mixed-workspace-slots'),
      ),
    ).toEqual([]);
  });

  it('restores the previous slots when the local save is rejected', async () => {
    saveLocal.mockResolvedValueOnce(false);
    render();
    const before = [LOCAL_B, LOCAL_A, MANAGED_1];
    const next = [LOCAL_A, LOCAL_B, MANAGED_1];

    await act(async () => {
      await current.saveOrder(before, next, LOCAL_A);
    });

    expect(saveLocal).toHaveBeenCalled();
    expect(managedHandle.saveOrder).not.toHaveBeenCalled();
    expect(current.slots).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('saves local paths when the provider has no workspace binding', async () => {
    render({ withHandle: false });
    await act(async () => {
      await current.saveOrder([LOCAL_A, LOCAL_B], [LOCAL_B, LOCAL_A], LOCAL_B);
    });
    expect(saveLocal).toHaveBeenCalledExactlyOnceWith(['/b', '/a']);
    expect(current.slots).toEqual([]);
  });

  it('ignores a layout move until the managed provider scope is known', async () => {
    // Mirrors a host that has not published workspaceOrder yet.
    render({ withHandle: false });

    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, MANAGED_1],
        [MANAGED_1, LOCAL_A],
        LOCAL_A,
      );
    });

    expect(saveLocal).not.toHaveBeenCalled();
    expect(current.slots).toEqual([]);
    expect(
      Object.keys(localStorage).filter((key) =>
        key.includes('mixed-workspace-slots'),
      ),
    ).toEqual([]);
  });

  it('keeps the layout keyed to the provider scope', async () => {
    render();
    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, MANAGED_1, MANAGED_2],
        [MANAGED_1, LOCAL_A, MANAGED_2],
        LOCAL_A,
      );
    });
    const keys = Object.keys(localStorage).filter((key) =>
      key.includes('mixed-workspace-slots'),
    );
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain('managed:product');
  });

  it('saves the local order and the layout while the provider order loads', async () => {
    managedHandle = { ...managedHandle, ready: false, canReorder: false };
    render();
    const before = [LOCAL_A, MANAGED_1, LOCAL_B];
    const next = [MANAGED_1, LOCAL_B, LOCAL_A];

    await act(async () => {
      await current.saveOrder(before, next, LOCAL_B);
    });

    expect(saveLocal).toHaveBeenCalledWith(['/b', '/a']);
    expect(current.slots).toEqual(['managed', 'local', 'local']);
    expect(storedSlots()).toEqual([
      JSON.stringify(['managed', 'local', 'local']),
    ]);
  });

  it('stores a layout-only move while the provider order is not ready', async () => {
    managedHandle = { ...managedHandle, ready: false, canReorder: false };
    render();
    expect(current.slots).toEqual([]);

    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, MANAGED_1],
        [MANAGED_1, LOCAL_A],
        LOCAL_A,
      );
    });

    expect(saveLocal).not.toHaveBeenCalled();
    expect(managedHandle.saveOrder).not.toHaveBeenCalled();
    expect(current.slots).toEqual(['managed', 'local']);
    expect(storedSlots()).toEqual([JSON.stringify(['managed', 'local'])]);
  });

  it('saves bare cwds when there is no managed source', async () => {
    render({ withManaged: false });

    await act(async () => {
      await current.saveOrder(['/a', '/b'], ['/b', '/a'], '/b');
    });

    expect(saveLocal).toHaveBeenCalledExactlyOnceWith(['/b', '/a']);
    expect(managedHandle.saveOrder).not.toHaveBeenCalled();
    expect(current.slots).toEqual([]);
    expect(storedSlots()).toEqual([]);
  });

  it('refuses a local move while local reordering is off', async () => {
    render({ localCanReorder: false });
    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, LOCAL_B, MANAGED_1],
        [LOCAL_B, LOCAL_A, MANAGED_1],
        LOCAL_B,
      );
    });
    expect(saveLocal).not.toHaveBeenCalled();
    expect(managedHandle.saveOrder).not.toHaveBeenCalled();
    expect(current.slots).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('refuses a managed move while the provider cannot reorder', async () => {
    managedHandle = { ...managedHandle, canReorder: false };
    render();
    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, MANAGED_2, MANAGED_1],
        [LOCAL_A, MANAGED_1, MANAGED_2],
        MANAGED_1,
      );
    });
    expect(managedHandle.saveOrder).not.toHaveBeenCalled();
    expect(saveLocal).not.toHaveBeenCalled();
    expect(current.slots).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports busy and drops a reorder while a save is pending', async () => {
    const pending = deferred<boolean>();
    saveLocal.mockReturnValueOnce(pending.promise);
    render();

    let first!: Promise<void>;
    act(() => {
      first = current.saveOrder(
        [LOCAL_A, LOCAL_B, MANAGED_1],
        [LOCAL_B, LOCAL_A, MANAGED_1],
        LOCAL_B,
      );
    });
    expect(current.busy).toBe(true);
    expect(saveLocal).toHaveBeenCalledTimes(1);

    await act(async () => {
      await current.saveOrder(
        [LOCAL_B, LOCAL_A, MANAGED_1],
        [LOCAL_A, LOCAL_B, MANAGED_1],
        LOCAL_A,
      );
    });
    expect(saveLocal).toHaveBeenCalledTimes(1);
    expect(current.busy).toBe(true);

    await act(async () => {
      pending.resolve(true);
      await first;
    });
    expect(current.busy).toBe(false);
    expect(current.slots).toEqual([]);
  });

  it('rolls the slots back when a layout-changing local save is rejected', async () => {
    saveLocal.mockResolvedValueOnce(false);
    render();
    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, MANAGED_1, LOCAL_B],
        [MANAGED_1, LOCAL_B, LOCAL_A],
        LOCAL_A,
      );
    });

    expect(saveLocal).toHaveBeenCalledWith(['/b', '/a']);
    expect(current.slots).toEqual([]);
    expect(storedSlots()).toEqual([]);
  });

  it('rolls the slots back when a layout-changing managed save fails', async () => {
    const failure = new Error('server down');
    vi.mocked(managedHandle.saveOrder).mockRejectedValueOnce(failure);
    render();
    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, MANAGED_2, MANAGED_1],
        [MANAGED_1, LOCAL_A, MANAGED_2],
        MANAGED_1,
      );
    });

    expect(onError).toHaveBeenCalledWith(failure);
    expect(current.slots).toEqual([]);
    expect(storedSlots()).toEqual([]);
  });

  it('ignores a save that settles after the scope switches', async () => {
    const pending = deferred<boolean>();
    saveLocal.mockReturnValueOnce(pending.promise);
    localStorage.setItem(
      `qwen.web-shell.sidebar.mixed-workspace-slots:${JSON.stringify(['https://b.example', 'managed:product'])}`,
      JSON.stringify(['managed', 'local']),
    );
    const { rerender } = render({ scope: 'https://a.example' });

    let save!: Promise<void>;
    act(() => {
      save = current.saveOrder([LOCAL_A, LOCAL_B], [LOCAL_B, LOCAL_A], LOCAL_B);
    });
    rerender('https://b.example');
    expect(current.slots).toEqual(['managed', 'local']);

    await act(async () => {
      pending.reject(new Error('scope a failed'));
      await save;
    });
    expect(onError).not.toHaveBeenCalled();
    expect(current.slots).toEqual(['managed', 'local']);
    expect(storedSlots()).toEqual([JSON.stringify(['managed', 'local'])]);
  });

  it('keeps saveOrder active after React StrictMode initial mount cycle', async () => {
    function StrictHarness() {
      current = useMixedWorkspaceOrder({
        scope: 'https://daemon.example',
        hasManagedSource: true,
        localCanReorder: true,
        saveLocalOrder: saveLocal,
        managedOrderHandle: managedHandle,
        onError,
      });
      return null;
    }
    act(() =>
      root.render(
        <StrictMode>
          <StrictHarness />
        </StrictMode>,
      ),
    );
    await act(async () => {
      await current.saveOrder(
        [LOCAL_A, MANAGED_1, MANAGED_2],
        [MANAGED_1, LOCAL_A, MANAGED_2],
        LOCAL_A,
      );
    });
    expect(current.slots).toEqual(['managed', 'local', 'managed']);
    expect(storedSlots()).toEqual([
      JSON.stringify(['managed', 'local', 'managed']),
    ]);
  });

  it('ignores an in-flight save that rejects or resolves after unmount', async () => {
    const pending = deferred<boolean>();
    vi.mocked(managedHandle.saveOrder).mockReturnValueOnce(pending.promise);
    render();
    let save!: Promise<void>;
    act(() => {
      save = current.saveOrder(
        [LOCAL_A, MANAGED_2, MANAGED_1],
        [MANAGED_1, LOCAL_A, MANAGED_2],
        MANAGED_1,
      );
    });
    act(() => root.unmount());
    await act(async () => {
      pending.resolve(true);
      await save;
    });
    expect(onError).not.toHaveBeenCalled();
    expect(storedSlots()).toEqual([]);
  });

  it('mints a fresh owner on daemon scope switch even before a managed handle arrives', async () => {
    const pending = deferred<boolean>();
    saveLocal.mockReturnValueOnce(pending.promise);
    const { rerender } = render({
      scope: 'https://a.example',
      withHandle: false,
    });
    let save!: Promise<void>;
    act(() => {
      save = current.saveOrder([LOCAL_A, LOCAL_B], [LOCAL_B, LOCAL_A], LOCAL_B);
    });
    expect(current.busy).toBe(true);

    rerender('https://b.example');
    expect(current.busy).toBe(false);
    await act(async () => {
      pending.reject(new Error('old scope failed'));
      await save;
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps the saved order successful when the browser store rejects the layout', async () => {
    vi.mocked(Storage.prototype.setItem).mockImplementationOnce(() => {
      throw new Error('QuotaExceededError');
    });
    render();
    const before = [LOCAL_A, MANAGED_1, MANAGED_2];
    const next = [MANAGED_1, LOCAL_A, MANAGED_2];

    await act(async () => {
      await current.saveOrder(before, next, LOCAL_A);
    });

    expect(onError).not.toHaveBeenCalled();
    expect(current.slots).toEqual(['managed', 'local', 'managed']);
  });
});
