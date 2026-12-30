// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useModelDraftLeaveGuard } from './ModelDraftGuard';
function renderGuard(initialProps = { dirty: true, saving: false }) {
  const discard = vi.fn();
  const hook = renderHook(
    ({ dirty, saving }: { dirty: boolean; saving: boolean }) =>
      useModelDraftLeaveGuard(dirty, discard, saving),
    { initialProps },
  );
  return { discard, ...hook };
}
describe('useModelDraftLeaveGuard', () => {
  it('runs pending dispose cleanup on unmount without running actions or cancels', () => {
    const { result, unmount, discard } = renderGuard();
    const action = vi.fn();
    const cancel = vi.fn();
    const dispose = vi.fn();
    act(() => result.current.guardNavigation(action, cancel, dispose));
    expect(result.current.dialogOpen).toBe(true);
    unmount();
    expect(dispose).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });
  it('does not run dispose on explicit cancel or confirm', () => {
    const { result, discard } = renderGuard();
    const cancel = vi.fn();
    const dispose = vi.fn();
    act(() => result.current.guardNavigation(vi.fn(), cancel, dispose));
    act(() => result.current.cancelDiscard());
    expect(cancel).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    const action = vi.fn();
    const confirmCancel = vi.fn();
    act(() => result.current.guardNavigation(action, confirmCancel, dispose));
    act(() => result.current.confirmDiscard());
    expect(discard).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledOnce();
    expect(confirmCancel).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });
  it('does not discard fresh edits after a reload flushes a deferred discard', () => {
    const { result, rerender, discard } = renderGuard({
      dirty: true,
      saving: true,
    });
    const action = vi.fn();
    act(() => result.current.guardNavigation(action));
    act(() => result.current.confirmDiscard());
    expect(action).not.toHaveBeenCalled();
    rerender({ dirty: false, saving: true });
    expect(action).toHaveBeenCalledOnce();
    rerender({ dirty: true, saving: true });
    rerender({ dirty: true, saving: false });
    expect(discard).not.toHaveBeenCalled();
  });
});
