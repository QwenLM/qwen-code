// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SessionTreeRenderOptions } from './sessionTree';
import { useRowMenuAnchor } from './useRowMenuAnchor';

type Target = { session: { sessionId: string } } | null;

interface HarnessProps {
  groupMenu?: Target;
  detailsDialogTarget?: Target;
  actionSheetTarget?: Target;
}

function useHarness({
  groupMenu = null,
  detailsDialogTarget = null,
  actionSheetTarget = null,
}: HarnessProps) {
  return useRowMenuAnchor(groupMenu, detailsDialogTarget, actionSheetTarget);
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
    const { result, rerender } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    act(() => {
      result.current.open('A', a.tree);
      result.current.holdGroup('A');
    });
    rerender({ groupMenu: { session: { sessionId: 'A' } } });
    act(() => {
      result.current.holdActionSheet('B', b.tree);
    });
    rerender({
      groupMenu: null,
      actionSheetTarget: { session: { sessionId: 'B' } },
    });
    expect(b.handle.current).toBe(true);
    expect(b.handle.calls).toEqual([true]);
  });

  it('releases the anchor only after all held tokens close', () => {
    const a = makeTree();
    const { result, rerender } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let menuToken: number | null = null;
    act(() => {
      menuToken = result.current.open('A', a.tree);
      result.current.holdGroup('A');
    });
    rerender({ groupMenu: { session: { sessionId: 'A' } } });
    act(() => result.current.release(menuToken));
    expect(a.handle.current).toBe(true);
    rerender({ groupMenu: null });
    expect(a.handle.current).toBe(false);
  });

  it('keeps a reopened same-session menu token through group close', () => {
    const a = makeTree();
    const { result, rerender } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let firstToken: number | null = null;
    let secondToken: number | null = null;
    act(() => {
      firstToken = result.current.open('A', a.tree);
      result.current.holdGroup('A');
    });
    rerender({ groupMenu: { session: { sessionId: 'A' } } });
    act(() => {
      secondToken = result.current.open('A', a.tree);
      result.current.release(firstToken);
    });
    expect(a.handle.current).toBe(true);
    act(() => result.current.release(secondToken));
    expect(a.handle.current).toBe(true);
    rerender({ groupMenu: null });
    expect(a.handle.current).toBe(false);
  });

  it('does not release a row-menu anchor when an untracked menu opens', () => {
    const a = makeTree();
    const { result } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let token: number | null = null;
    act(() => {
      token = result.current.open('A', a.tree);
      expect(result.current.open('A', undefined)).toBeNull();
    });
    expect(a.handle.current).toBe(true);
    act(() => result.current.release(token));
    expect(a.handle.current).toBe(false);
  });

  it('keeps another surface token after an action sheet closes', () => {
    const a = makeTree();
    const { result, rerender } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let sheetToken: number | null = null;
    let menuToken: number | null = null;
    act(() => {
      sheetToken = result.current.holdActionSheet('A', a.tree);
    });
    rerender({ actionSheetTarget: { session: { sessionId: 'A' } } });
    act(() => {
      menuToken = result.current.open('A', a.tree);
      result.current.release(sheetToken);
    });
    expect(a.handle.current).toBe(true);
    act(() => result.current.release(menuToken));
    expect(a.handle.current).toBe(false);
  });

  it('releases details hold when the dialog closes', () => {
    const a = makeTree();
    const { result, rerender } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let menuToken: number | null = null;
    act(() => {
      menuToken = result.current.open('A', a.tree);
      result.current.holdDetails('A');
    });
    rerender({ detailsDialogTarget: { session: { sessionId: 'A' } } });
    act(() => result.current.release(menuToken));
    expect(a.handle.current).toBe(true);
    rerender({ detailsDialogTarget: null });
    expect(a.handle.current).toBe(false);
  });

  it('notifies every tree that opened the same session before releasing', () => {
    const a = makeTree();
    const b = makeTree();
    const { result } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let tokenA: number | null = null;
    let tokenB: number | null = null;
    act(() => {
      tokenA = result.current.open('A', a.tree);
      tokenB = result.current.open('A', b.tree);
    });
    expect(a.handle.current).toBe(true);
    expect(b.handle.current).toBe(true);
    act(() => result.current.release(tokenA));
    expect(a.handle.current).toBe(true);
    act(() => result.current.release(tokenB));
    expect(a.handle.current).toBe(false);
    expect(b.handle.current).toBe(false);
  });

  it('keeps a new group request hold when a prior group menu closes in the same commit', () => {
    const a = makeTree();
    const { result, rerender } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let menuToken: number | null = null;
    let secondMenuToken: number | null = null;
    let newGroupToken: number | null = null;
    act(() => {
      menuToken = result.current.open('A', a.tree);
      result.current.holdGroup('A');
    });
    rerender({ groupMenu: { session: { sessionId: 'A' } } });
    act(() => {
      secondMenuToken = result.current.open('A', a.tree);
      result.current.cancelGroup();
      newGroupToken = result.current.holdGroup('A');
      result.current.release(menuToken);
      result.current.release(secondMenuToken);
    });
    rerender({ groupMenu: null });
    expect(result.current.isActive(newGroupToken)).toBe(true);
    expect(a.handle.current).toBe(true);
    act(() => result.current.release(newGroupToken));
    expect(a.handle.current).toBe(false);
  });

  it('releases a replaced hold token on action sheet reopen', () => {
    const a = makeTree();
    const { result, rerender } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let first: number | null = null;
    let second: number | null = null;
    act(() => {
      first = result.current.holdActionSheet('A', a.tree);
    });
    rerender({ actionSheetTarget: { session: { sessionId: 'A' } } });
    act(() => {
      second = result.current.holdActionSheet('A', a.tree);
      result.current.release(second);
    });
    expect(a.handle.current).toBe(false);
    expect(result.current.isActive(first)).toBe(false);
  });

  it('invalidates a group hold when another session anchor replaces it', () => {
    const a = makeTree();
    const b = makeTree();
    const { result } = renderHook(useHarness, {
      initialProps: {} as HarnessProps,
    });
    let groupToken: number | null = null;
    let bToken: number | null = null;
    act(() => {
      result.current.open('A', a.tree);
      groupToken = result.current.holdGroup('A');
      bToken = result.current.open('B', b.tree);
    });
    expect(a.handle.current).toBe(false);
    expect(result.current.isActive(groupToken)).toBe(false);
    expect(b.handle.current).toBe(true);
    act(() => {
      result.current.release(groupToken);
      result.current.release(bToken);
    });
    expect(b.handle.current).toBe(false);
  });
});
