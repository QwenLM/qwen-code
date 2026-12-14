/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createElement,
  useCallback,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { SplitViewProps } from '../components/SplitView';
import type { SessionActionSheetItem } from '../components/sidebar/SessionActionSheet';
import {
  buildSidebarSplitActionSheetItems,
  getSidebarSplitMenuState,
  SidebarSplitIndicator,
} from '../components/sidebar/SidebarSplitIndicator';
import { MAX_SPLIT_PANES } from '../utils/splitUrl';

interface SidebarSplitCoordinationParams {
  splitSessionIds?: readonly string[];
  pendingIntentIdsRef?: SplitViewProps['pendingIntentIdsRef'];
  splitPaneWorkspaceCwds?: ReadonlyMap<string, string>;
  onFocusSplitPane?: (sessionId: string) => void;
  onAddSessionToSplitView?: (sessionId: string) => void;
}

type Translate = Parameters<typeof getSidebarSplitMenuState>[3];

interface SidebarSplitActionContext {
  sessionId: string;
  isCurrent: boolean;
  busy: boolean;
  t: Translate;
}

export function useSidebarSplitCoordination({
  splitSessionIds,
  pendingIntentIdsRef,
  splitPaneWorkspaceCwds,
  onFocusSplitPane,
  onAddSessionToSplitView,
}: SidebarSplitCoordinationParams) {
  const pendingSplitPaneCount = useSyncSplitIntentCount(
    pendingIntentIdsRef,
    splitSessionIds,
  );
  const latestFocusRef = useRef({
    splitSessionIds,
    splitPaneWorkspaceCwds,
    onFocusSplitPane,
  });
  useLayoutEffect(() => {
    latestFocusRef.current = {
      splitSessionIds,
      splitPaneWorkspaceCwds,
      onFocusSplitPane,
    };
  }, [splitSessionIds, splitPaneWorkspaceCwds, onFocusSplitPane]);

  const canFocusPane = useCallback(
    (sessionId: string, workspaceCwd: string) => {
      const paneCwd = splitPaneWorkspaceCwds?.get(sessionId);
      return paneCwd !== undefined && paneCwd === workspaceCwd;
    },
    [splitPaneWorkspaceCwds],
  );
  const focusPane = useCallback(
    (sessionId: string, workspaceCwd: string): boolean => {
      const current = latestFocusRef.current;
      const paneCwd = current.splitPaneWorkspaceCwds?.get(sessionId);
      if (
        paneCwd === undefined ||
        paneCwd !== workspaceCwd ||
        !current.splitSessionIds?.includes(sessionId) ||
        !current.onFocusSplitPane
      ) {
        return false;
      }
      current.onFocusSplitPane(sessionId);
      return true;
    },
    [],
  );

  const appendTouchItems = useCallback(
    (
      items: SessionActionSheetItem[],
      context: SidebarSplitActionContext,
      workspaceCwd: string,
    ) => {
      items.push(
        ...buildSidebarSplitActionSheetItems({
          ...context,
          splitSessionIds,
          pendingPaneCount: pendingSplitPaneCount,
          onFocusSplitPane:
            canFocusPane(context.sessionId, workspaceCwd) && onFocusSplitPane
              ? () => focusPane(context.sessionId, workspaceCwd)
              : undefined,
          onAddSessionToSplitView,
        }),
      );
    },
    [
      canFocusPane,
      focusPane,
      onAddSessionToSplitView,
      onFocusSplitPane,
      pendingSplitPaneCount,
      splitSessionIds,
    ],
  );

  const appendMenuItem = useCallback(
    (items: SessionActionSheetItem[], context: SidebarSplitActionContext) => {
      if (!onAddSessionToSplitView) return;
      const { sessionId, isCurrent, busy, t } = context;
      const splitMenu = getSidebarSplitMenuState(
        sessionId,
        isCurrent,
        splitSessionIds,
        t,
        pendingSplitPaneCount,
      );
      items.push({
        id: 'split',
        label: t('sidebar.addToSplitView'),
        disabled: busy || splitMenu.disabled,
        disabledTitle: splitMenu.disabledTitle,
        onSelect: () => onAddSessionToSplitView(sessionId),
      });
    },
    [onAddSessionToSplitView, pendingSplitPaneCount, splitSessionIds],
  );

  const getRowIndicator = useCallback(
    ({
      sessionId,
      sessionLabel,
      workspaceCwd,
      allowIndicator,
      canAddToSplit,
    }: {
      sessionId: string;
      sessionLabel: string;
      workspaceCwd: string;
      allowIndicator: boolean;
      canAddToSplit: boolean;
    }) => {
      const paneIndex = splitSessionIds
        ? splitSessionIds.indexOf(sessionId)
        : -1;
      const canFocus = canFocusPane(sessionId, workspaceCwd);
      const showSplitIndicator = allowIndicator && (paneIndex < 0 || canFocus);
      const hasSplitIndicator = Boolean(
        showSplitIndicator &&
          splitSessionIds &&
          (canFocus ||
            (!splitSessionIds.includes(sessionId) &&
              canAddToSplit &&
              splitSessionIds.length + (pendingSplitPaneCount ?? 0) <
                MAX_SPLIT_PANES)),
      );
      const indicator = showSplitIndicator
        ? createElement(SidebarSplitIndicator, {
            sessionId,
            sessionLabel,
            splitSessionIds,
            pendingPaneCount: pendingSplitPaneCount,
            canAddToSplit,
            onFocusSplitPane: onFocusSplitPane
              ? () => {
                  focusPane(sessionId, workspaceCwd);
                }
              : undefined,
            onAddToSplit: onAddSessionToSplitView,
          })
        : undefined;
      return { indicator, hasSplitIndicator };
    },
    [
      canFocusPane,
      focusPane,
      onAddSessionToSplitView,
      onFocusSplitPane,
      pendingSplitPaneCount,
      splitSessionIds,
    ],
  );

  return {
    pendingSplitPaneCount,
    appendTouchItems,
    appendMenuItem,
    getRowIndicator,
  };
}

function useSyncSplitIntentCount(
  pendingIntentIdsRef: SplitViewProps['pendingIntentIdsRef'],
  splitSessionIds: readonly string[] | undefined,
) {
  const subscribe = useCallback(
    (listener: () => void) =>
      pendingIntentIdsRef?.subscribe?.(listener) ?? (() => {}),
    [pendingIntentIdsRef],
  );
  const getSnapshot = useCallback(
    () => pendingIntentIdsRef?.current?.length,
    [pendingIntentIdsRef],
  );
  const pendingIntentCount = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );
  return pendingIntentIdsRef
    ? Math.max(
        0,
        (pendingIntentCount ?? splitSessionIds?.length ?? 0) -
          (splitSessionIds?.length ?? 0),
      )
    : 0;
}
