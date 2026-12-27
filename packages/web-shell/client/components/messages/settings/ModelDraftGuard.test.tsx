// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useModelDraftLeaveGuard } from './ModelDraftGuard';

describe('useModelDraftLeaveGuard', () => {
  it('runs pending dispose cleanup on unmount without running actions or cancels', () => {
    const discard = vi.fn();
    const { result, unmount } = renderHook(() =>
      useModelDraftLeaveGuard(true, discard, false),
    );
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
    const discard = vi.fn();
    const { result } = renderHook(() =>
      useModelDraftLeaveGuard(true, discard, false),
    );
    const cancelAction = vi.fn();
    const cancel = vi.fn();
    const cancelDispose = vi.fn();
    act(() =>
      result.current.guardNavigation(cancelAction, cancel, cancelDispose),
    );
    act(() => result.current.cancelDiscard());
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancelDispose).not.toHaveBeenCalled();

    const confirmAction = vi.fn();
    const confirmCancel = vi.fn();
    const confirmDispose = vi.fn();
    act(() =>
      result.current.guardNavigation(
        confirmAction,
        confirmCancel,
        confirmDispose,
      ),
    );
    act(() => result.current.confirmDiscard());
    expect(discard).toHaveBeenCalledOnce();
    expect(confirmAction).toHaveBeenCalledOnce();
    expect(confirmCancel).not.toHaveBeenCalled();
    expect(confirmDispose).not.toHaveBeenCalled();
  });
});
