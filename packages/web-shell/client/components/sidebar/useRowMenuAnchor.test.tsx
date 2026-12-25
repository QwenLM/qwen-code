// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SessionTreeRenderOptions } from './sessionTree';
import { useRowMenuAnchor } from './useRowMenuAnchor';

interface HarnessProps {
  groupMenuOpening?: boolean;
  groupMenuOpeningSession?: string | null;
  groupMenu?: { session: { sessionId: string } } | null;
  detailsDialogTarget?: { session: { sessionId: string } } | null;
  actionSheetTarget?: { session: { sessionId: string } } | null;
}

function useHarness({
  groupMenuOpening = false,
  groupMenuOpeningSession = null,
  groupMenu = null,
  detailsDialogTarget = null,
  actionSheetTarget = null,
}: HarnessProps) {
  const groupMenuOpeningRef = { current: groupMenuOpening };
  const groupMenuOpeningSessionRef = { current: groupMenuOpeningSession };
  return useRowMenuAnchor(
    groupMenuOpeningRef,
    groupMenuOpeningSessionRef,
    groupMenu,
    detailsDialogTarget,
    actionSheetTarget,
  );
}

function makeTree() {
  const handle = { current: false, calls: [] as boolean[] };
  const tree = {
    onRowMenuOpenChange: (open: boolean) => {
      handle.current = open;
      handle.calls.push(open);
    },
  } as unknown as SessionTreeRenderOptions;
  return { handle, tree };
}

describe('useRowMenuAnchor', () => {
  it('keeps a new action-sheet anchor when an older group menu closes', () => {
    const a = makeTree();
    const b = makeTree();
    const base: HarnessProps = {
      groupMenu: { session: { sessionId: 'A' } },
    };
    const { result, rerender } = renderHook(useHarness, {
      initialProps: base,
    });
    act(() => result.current.open('A', a.tree, 'row-menu'));
    rerender(base);
    act(() => {
      result.current.open('B', b.tree, 'action-sheet');
    });
    rerender({
      groupMenu: null,
      actionSheetTarget: { session: { sessionId: 'B' } },
    });
    expect(b.handle.current).toBe(true);
    expect(b.handle.calls).toEqual([true]);
  });

  it('does not release a newer same-session anchor with an old group token', () => {
    const a = makeTree();
    const { result } = renderHook(useHarness, { initialProps: {} });
    act(() => result.current.open('A', a.tree, 'row-menu'));
    const token = result.current.capture('A');
    expect(token).not.toBeNull();
    act(() => result.current.open('A', a.tree, 'action-sheet'));
    const callsBefore = a.handle.calls.length;
    expect(a.handle.current).toBe(true);
    act(() => result.current.releaseToken(token));
    expect(a.handle.current).toBe(true);
    expect(a.handle.calls).toHaveLength(callsBefore);
  });

  it('releases the matching anchor when a canceled group request finishes', () => {
    const a = makeTree();
    const { result } = renderHook(useHarness, { initialProps: {} });
    act(() => result.current.open('A', a.tree, 'row-menu'));
    const token = result.current.capture('A');
    act(() => result.current.releaseToken(token));
    expect(a.handle.current).toBe(false);
    expect(result.current.capture('A')).toBeNull();
  });

  it('ignores a row-menu close when an action sheet owns the anchor', () => {
    const a = makeTree();
    const { result } = renderHook(useHarness, { initialProps: {} });
    act(() => result.current.open('A', a.tree, 'row-menu'));
    act(() => result.current.open('A', a.tree, 'action-sheet'));
    const callsBefore = a.handle.calls.length;
    act(() => result.current.close('A'));
    expect(a.handle.current).toBe(true);
    expect(a.handle.calls).toHaveLength(callsBefore);
  });

  it('releases another row menu while only a different group request is pending', () => {
    const b = makeTree();
    const { result } = renderHook(useHarness, {
      initialProps: {
        groupMenuOpening: true,
        groupMenuOpeningSession: 'A',
      },
    });
    act(() => result.current.open('B', b.tree, 'row-menu'));
    act(() => result.current.close('B'));
    expect(b.handle.current).toBe(false);
  });

  it('releases the captured anchor when its group menu closes', () => {
    const a = makeTree();
    const { result, rerender } = renderHook(useHarness, {
      initialProps: { groupMenu: null } as HarnessProps,
    });
    act(() => result.current.open('A', a.tree, 'row-menu'));
    rerender({ groupMenu: { session: { sessionId: 'A' } } });
    rerender({ groupMenu: null });
    expect(a.handle.current).toBe(false);
  });
});
