// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
import {
  useSplitViewBridge,
  type SplitViewBridgeParams,
} from './useSplitViewBridge';

describe('useSplitViewBridge', () => {
  let container: HTMLDivElement;
  let root: Root;
  let params: SplitViewBridgeParams;
  let setSplitSessionIds: ReturnType<typeof vi.fn>;
  let setOuterSplitPanePending: ReturnType<typeof vi.fn>;
  let closeUsageTabs: ReturnType<typeof vi.fn>;
  let onSplitSessionIdsChange: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    setSplitSessionIds = vi.fn();
    setOuterSplitPanePending = vi.fn();
    closeUsageTabs = vi.fn();
    onSplitSessionIdsChange = vi.fn();
    params = {
      mainView: 'split',
      overloadPaused: false,
      sessionId: 'outer',
      closeUsageTabsRef: { current: closeUsageTabs },
      splitSessionIdsRef: { current: ['a', 'b', 'c'] },
      externalSplitControlled: false,
      setSplitSessionIds,
      setOuterSplitPanePending,
      reconcileExternalSplitIntentRef: { current: undefined },
      onSplitSessionIdsChangeRef: { current: onSplitSessionIdsChange },
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function mount(overrides: Partial<SplitViewBridgeParams> = {}) {
    let latest!: ReturnType<typeof useSplitViewBridge>;
    function Harness({ next }: { next: Partial<SplitViewBridgeParams> }) {
      latest = useSplitViewBridge({ ...params, ...next });
      return null;
    }
    act(() => root.render(<Harness next={overrides} />));
    return {
      latest: () => latest,
      rerender: (next: Partial<SplitViewBridgeParams>) =>
        act(() => root.render(<Harness next={next} />)),
    };
  }

  it('only offers the sidebar focus action while the split is mounted', () => {
    const split = mount({ mainView: 'split' });
    expect(split.latest().sidebarProps.onFocusSplitPane).toBeTypeOf('function');

    // The sidebar can show a badge from the pending pane set while the split is
    // not mounted, so the gate must withhold the callback there.
    const chat = mount({ mainView: 'chat' });
    expect(chat.latest().sidebarProps.onFocusSplitPane).toBeUndefined();
  });

  it('bumps the focus nonce so re-clicking the same badge focuses again', () => {
    const { latest } = mount();
    expect(latest().paneProps.focusPaneRequest).toBeNull();

    act(() => latest().sidebarProps.onFocusSplitPane?.('b'));
    expect(latest().paneProps.focusPaneRequest).toEqual({
      sessionId: 'b',
      nonce: 1,
    });

    act(() => latest().sidebarProps.onFocusSplitPane?.('b'));
    expect(latest().paneProps.focusPaneRequest).toEqual({
      sessionId: 'b',
      nonce: 2,
    });
  });

  it('closes usage tabs for removed panes only and publishes the new list', () => {
    const { latest } = mount();
    act(() => latest().onPanesChange(['a', 'c']));
    expect(closeUsageTabs).toHaveBeenCalledWith(['b'], true);
    expect(setSplitSessionIds).toHaveBeenCalledWith(['a', 'c']);
    expect(onSplitSessionIdsChange).toHaveBeenCalledWith(['a', 'c']);
  });

  it('leaves the pane list to the host in controlled mode but still reports it', () => {
    const { latest } = mount({ externalSplitControlled: true });
    act(() => latest().onPanesChange(['a']));
    expect(setSplitSessionIds).not.toHaveBeenCalled();
    expect(onSplitSessionIdsChange).toHaveBeenCalledWith(['a']);
  });

  it('rolls back controlled intent when the host notification throws', () => {
    const writerRef: {
      current: ((ids: string[]) => void) | undefined;
    } = {
      current: vi.fn(() => {
        throw new Error('host rejected');
      }),
    };
    const { latest } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b', 'c'],
      splitSessionIdsRef: { current: ['a', 'b', 'c'] },
      onSplitSessionIdsChangeRef: writerRef,
    });
    const intentRef = latest().paneProps.pendingIntentIdsRef;
    const listener = vi.fn();
    intentRef?.subscribe?.(listener);
    let thrown: unknown;
    act(() => {
      try {
        latest().onPanesChange(['a', 'c', 'd']);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(Error);
    expect(intentRef?.current).toEqual(['a', 'b', 'c']);
    expect(listener).not.toHaveBeenCalled();
    expect(closeUsageTabs).not.toHaveBeenCalled();
    expect(latest().paneProps.externallyAcceptedPaneIds).toEqual([
      'a',
      'b',
      'c',
    ]);

    const working = vi.fn();
    writerRef.current = working;
    act(() => latest().onPanesChange(['a', 'c']));
    expect(working).toHaveBeenCalledExactlyOnceWith(['a', 'c']);
    expect(listener).toHaveBeenCalledOnce();
    expect(intentRef?.current).toEqual(['a', 'c']);
    expect(closeUsageTabs).toHaveBeenCalledExactlyOnceWith(['b'], true);
  });

  it('does not offer creation to a read-only externally controlled host', () => {
    const readOnly = mount({
      externalSplitControlled: true,
      onSplitSessionIdsChangeRef: { current: undefined },
    });
    expect(readOnly.latest().paneProps.canAcceptNewPanes).toBe(false);

    const writable = mount({ externalSplitControlled: true });
    expect(writable.latest().paneProps.canAcceptNewPanes).toBe(true);
  });

  it.each([false, true])(
    'preserves a newer picker choice when an older pane creation completes (props settled=%s)',
    (propsSettled) => {
      const initialIds = ['a', 'b', 'c'];
      const pickerList = ['a', 'b', 'c', 'picker-session'];
      const { latest, rerender } = mount({
        externalSplitControlled: true,
        externalSplitRequestedIds: initialIds,
      });
      act(() => latest().onPanesChange(pickerList));
      // Classification has not updated the actual pane list yet.
      rerender({
        externalSplitControlled: true,
        externalSplitRequestedIds: propsSettled ? pickerList : initialIds,
      });
      act(() => latest().onPanesChange(['a', 'b', 'c', 'created-session']));
      expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
        'a',
        'b',
        'c',
        'picker-session',
        'created-session',
      ]);
    },
  );

  it('drops classified-away choices without dropping newer unclassified panes', () => {
    const initialRequested = ['a', 'b', 'c', 'picker-session'];
    const classified = [...initialRequested, 'created-session'];
    const { latest, rerender } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: initialRequested,
    });
    act(() => latest().onPanesChange(classified));
    rerender({
      externalSplitControlled: true,
      externalSplitRequestedIds: classified,
    });

    const reconcile = params.reconcileExternalSplitIntentRef.current;
    expect(reconcile).toBeTypeOf('function');
    expect(reconcile?.(classified, ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    act(() => latest().onPanesChange(['a', 'b', 'c', 'new-created-session']));

    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'a',
      'b',
      'c',
      'new-created-session',
    ]);
  });

  it('keeps a host-accepted proposal through successful classification', () => {
    const accepted = ['a', 'b', 'new-session'];
    const { latest, rerender } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b'],
    });
    act(() => latest().onPanesChange(accepted));
    rerender({
      externalSplitControlled: true,
      externalSplitRequestedIds: accepted,
    });
    expect(
      params.reconcileExternalSplitIntentRef.current?.(accepted, accepted),
    ).toEqual(accepted);
  });

  it('removes a classification-rejected id from the host acceptance projection', () => {
    const requested = ['a', 'b', 'new-session'];
    const { latest } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: requested,
      splitSessionIdsRef: { current: ['a', 'b'] },
    });
    act(() => latest().onPanesChange(requested));
    let reconciled: string[] | undefined;
    act(() => {
      reconciled = params.reconcileExternalSplitIntentRef.current?.(requested, [
        'a',
        'b',
      ]);
    });
    expect(reconciled).toEqual(['a', 'b']);
    expect(latest().paneProps.externallyAcceptedPaneIds).toEqual(['a', 'b']);
  });

  it('preserves unrelated pending panes during a pure close', () => {
    const actual = ['a', 'b'];
    const { latest, rerender } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b', 'pending-picker'],
      splitSessionIdsRef: { current: actual },
    });
    rerender({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b', 'pending-picker'],
    });
    act(() => latest().onPanesChange(['a']));
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'a',
      'pending-picker',
    ]);
    let reconciled: string[] | undefined;
    act(() => {
      reconciled = params.reconcileExternalSplitIntentRef.current?.(
        ['a', 'b', 'pending-picker'],
        ['a', 'b', 'pending-picker'],
      );
    });
    expect(reconciled).toEqual(['a', 'pending-picker']);
  });

  it('preserves order and unrelated pending intent through a pure reorder', () => {
    const { latest } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b', 'pending-picker'],
      splitSessionIdsRef: { current: ['a', 'b'] },
    });
    act(() => latest().onPanesChange(['b', 'a']));
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'b',
      'a',
      'pending-picker',
    ]);
  });

  it('updates the intent ref synchronously while the host leaves props unsettled', () => {
    const { latest } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a'],
    });
    act(() => latest().onPanesChange(['a', 'picker-sixth']));
    expect(latest().paneProps.pendingIntentIdsRef?.current).toEqual([
      'a',
      'picker-sixth',
    ]);
    expect(latest().paneProps.pendingPaneCount).toBe(1);

    act(() => latest().paneProps.onPaneCreationAbandoned('picker-sixth'));
    expect(latest().paneProps.pendingIntentIdsRef?.current).toEqual(['a']);
  });

  it('notifies one subscription at every external intent ref update', () => {
    const { latest, rerender } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b'],
      splitSessionIdsRef: { current: ['a', 'b'] },
    });
    const listener = vi.fn();
    const intentRef = latest().paneProps.pendingIntentIdsRef;
    const unsubscribe = intentRef?.subscribe?.(listener);
    expect(unsubscribe).toBeTypeOf('function');

    rerender({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b', 'host'],
      splitSessionIdsRef: { current: ['a', 'b'] },
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(intentRef?.current).toEqual(['a', 'b', 'host']);
    expect(latest().paneProps.pendingIntentIdsRef).toBe(intentRef);

    act(() => latest().onPanesChange(['a', 'b', 'host', 'picker']));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(intentRef?.current).toEqual(['a', 'b', 'host', 'picker']);

    act(() => {
      params.reconcileExternalSplitIntentRef.current?.(
        ['a', 'b', 'host', 'picker'],
        ['a', 'b', 'host'],
      );
    });
    expect(listener).toHaveBeenCalledTimes(3);
    expect(intentRef?.current).toEqual(['a', 'b', 'host']);

    act(() => latest().paneProps.onPaneCreationAbandoned('host'));
    expect(listener).toHaveBeenCalledTimes(4);
    expect(intentRef?.current).toEqual(['a', 'b']);

    unsubscribe?.();
    act(() => latest().onPanesChange(['a', 'b', 'later']));
    expect(listener).toHaveBeenCalledTimes(4);
    expect(intentRef?.current).toEqual(['a', 'b', 'later']);
  });

  it('rejects an append that would overflow pending intent without dropping ids', () => {
    const initial = ['a', 'b'];
    const { latest, rerender } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: initial,
      splitSessionIdsRef: { current: initial },
    });
    for (let count = 1; count <= 4; count++) {
      const requested = [
        ...initial,
        ...Array.from({ length: count }, (_, index) => `pending-${index + 1}`),
      ];
      act(() => latest().onPanesChange(requested));
      rerender({
        externalSplitControlled: true,
        externalSplitRequestedIds: initial,
      });
    }
    expect(latest().paneProps.pendingPaneCount).toBe(6);
    expect(latest().paneProps.canAcceptNewPanes).toBe(true);
    expect(latest().paneProps.externallyAcceptedPaneIds).toEqual(initial);
    onSplitSessionIdsChange.mockClear();

    act(() => latest().onPanesChange(['a', 'b', 'created-too-late']));
    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();
    expect(latest().paneProps.pendingPaneCount).toBe(6);
  });

  it('shares pending intent with Sidebar through the existing ref and listener', () => {
    const actual = ['a', 'b', 'c', 'd', 'e'];
    const { latest } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: actual,
      splitSessionIdsRef: { current: actual },
    });
    const intentRef = latest().sidebarProps.pendingIntentIdsRef;
    const listener = vi.fn();
    const unsubscribe = intentRef?.subscribe?.(listener);
    expect(intentRef?.current).toEqual(actual);
    expect(latest().paneProps.pendingPaneCount).toBe(5);

    act(() => latest().onPanesChange([...actual, 'pending-sixth']));

    expect(intentRef?.current).toEqual([...actual, 'pending-sixth']);
    expect(intentRef).toBe(latest().paneProps.pendingIntentIdsRef);
    expect(listener).toHaveBeenCalledOnce();
    expect(latest().paneProps.pendingPaneCount).toBe(5);
    expect(onSplitSessionIdsChange).toHaveBeenCalledExactlyOnceWith([
      ...actual,
      'pending-sixth',
    ]);

    act(() => latest().onPanesChange([...actual, 'seventh']));
    expect(listener).toHaveBeenCalledOnce();
    expect(onSplitSessionIdsChange).toHaveBeenCalledOnce();
    unsubscribe?.();
  });

  it('removes an abandoned creation intent without reviving it on a later close', () => {
    const { latest, rerender } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b'],
      splitSessionIdsRef: { current: ['a', 'b'] },
    });
    act(() => latest().onPanesChange(['a', 'b', 'new-session']));
    act(() => latest().paneProps.onPaneCreationAbandoned?.('new-session'));
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith(['a', 'b']);

    act(() => latest().onPanesChange(['a']));
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith(['a']);
    rerender({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a'],
    });
    expect(latest().paneProps.pendingPaneCount).toBe(1);
  });

  it('does not revive a host-removed pane during a pending-classification reorder or append', () => {
    const { latest, rerender } = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b', 'c'],
      splitSessionIdsRef: { current: ['a', 'b', 'c'] },
    });
    rerender({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'c'],
    });
    act(() => latest().onPanesChange(['c', 'b', 'a']));
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith(['c', 'a']);

    act(() => latest().onPanesChange(['c', 'a', 'new-session']));
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      'c',
      'a',
      'new-session',
    ]);
  });

  it('keeps onPanesChange stable so SplitView reporting cannot loop', () => {
    const { latest, rerender } = mount();
    const first = latest().onPanesChange;
    // A changing (e.g. language-dependent) function identity must not churn
    // the reported callback, or SplitView would re-publish its list as if the
    // user had closed a pane.
    rerender({ closeUsageTabsRef: { current: vi.fn() } });
    expect(latest().onPanesChange).toBe(first);

    rerender({ mainView: 'split', overloadPaused: true });
    expect(latest().onPanesChange).toBe(first);
    expect(latest().paneProps.overloadPaused).toBe(true);
  });

  it('keeps an abandoned id blocked through stale classification and writer removal, but allows explicit re-selection', () => {
    const actual = { current: ['a', 'b'] };
    const writerRef: {
      current: ((sessionIds: string[]) => void) | undefined;
    } = { current: onSplitSessionIdsChange };
    const split = mount({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b'],
      splitSessionIdsRef: actual,
      onSplitSessionIdsChangeRef: writerRef,
    });
    act(() => split.latest().onPanesChange(['a', 'b', 'x']));
    act(() => split.latest().paneProps.onPaneCreationAbandoned?.('x'));
    writerRef.current = undefined;
    split.rerender({
      externalSplitControlled: true,
      externalSplitRequestedIds: ['a', 'b'],
      splitSessionIdsRef: actual,
      onSplitSessionIdsChangeRef: writerRef,
    });

    let reconciled: string[] | undefined;
    act(() => {
      reconciled = params.reconcileExternalSplitIntentRef.current?.(
        ['a', 'b', 'x'],
        ['a', 'b', 'x'],
      );
    });
    expect(reconciled).toEqual(['a', 'b']);
    expect(split.latest().paneProps.externallyAcceptedPaneIds).toEqual([
      'a',
      'b',
    ]);

    writerRef.current = onSplitSessionIdsChange;
    act(() => split.latest().onPanesChange(['a', 'b', 'x']));
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith(['a', 'b', 'x']);
    expect(split.latest().paneProps.externallyAcceptedPaneIds).toEqual([
      'a',
      'b',
    ]);
  });

  it('reports outer-session pending membership', () => {
    const { latest } = mount();
    act(() => latest().onPendingPanesChange(['outer', 'a']));
    expect(setOuterSplitPanePending).toHaveBeenLastCalledWith(true);
    act(() => latest().onPendingPanesChange(['a']));
    expect(setOuterSplitPanePending).toHaveBeenLastCalledWith(false);
  });

  it('treats an absent outer session as not pending', () => {
    const { latest } = mount({ sessionId: undefined });
    act(() => latest().onPendingPanesChange(['a']));
    expect(setOuterSplitPanePending).toHaveBeenLastCalledWith(false);
  });
});
