/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { SessionTreeRenderOptions } from './sessionTree';

type RowMenuAnchorOwner = 'row-menu' | 'action-sheet';

interface FollowUpTarget {
  session: { sessionId: string };
}

interface RowMenuAnchorEntry {
  id: number;
  sessionId: string;
  owner: RowMenuAnchorOwner;
  release: () => void;
}

export function useRowMenuAnchor(
  groupMenuOpeningRef: { current: boolean },
  groupMenuOpeningSessionRef: { current: string | null },
  groupMenu: FollowUpTarget | null,
  detailsDialogTarget: FollowUpTarget | null,
  actionSheetTarget: FollowUpTarget | null,
) {
  const stateRef = useRef({
    groupMenuOpeningRef,
    groupMenuOpeningSessionRef,
    groupMenu,
    detailsDialogTarget,
    actionSheetTarget,
  });
  stateRef.current = {
    groupMenuOpeningRef,
    groupMenuOpeningSessionRef,
    groupMenu,
    detailsDialogTarget,
    actionSheetTarget,
  };
  const anchorRef = useRef<RowMenuAnchorEntry | null>(null);
  const nextIdRef = useRef(0);
  const groupMenuAnchorRef = useRef<number | null>(null);
  const dialogAnchorRef = useRef<number | null>(null);
  const actionSheetAnchorRef = useRef<number | null>(null);

  const releaseCurrent = useCallback(() => {
    const anchor = anchorRef.current;
    anchorRef.current = null;
    anchor?.release();
  }, []);

  const releaseIfCurrent = useCallback(
    (id: number | null) => {
      if (id !== null && anchorRef.current?.id === id) releaseCurrent();
    },
    [releaseCurrent],
  );

  useEffect(() => {
    if (groupMenu) {
      groupMenuAnchorRef.current = anchorRef.current?.id ?? null;
    } else if (groupMenuAnchorRef.current !== null) {
      const id = groupMenuAnchorRef.current;
      groupMenuAnchorRef.current = null;
      releaseIfCurrent(id);
    }
    if (detailsDialogTarget) {
      dialogAnchorRef.current = anchorRef.current?.id ?? null;
    } else if (dialogAnchorRef.current !== null) {
      const id = dialogAnchorRef.current;
      dialogAnchorRef.current = null;
      releaseIfCurrent(id);
    }
    if (actionSheetTarget) {
      actionSheetAnchorRef.current = anchorRef.current?.id ?? null;
    } else if (actionSheetAnchorRef.current !== null) {
      const id = actionSheetAnchorRef.current;
      actionSheetAnchorRef.current = null;
      window.setTimeout(() => {
        const current = stateRef.current;
        if (
          !current.actionSheetTarget &&
          !current.detailsDialogTarget &&
          !current.groupMenu
        ) {
          releaseIfCurrent(id);
        }
      }, 0);
    }
  }, [actionSheetTarget, detailsDialogTarget, groupMenu, releaseIfCurrent]);

  return useMemo(
    () => ({
      open(
        sessionId: string,
        tree: SessionTreeRenderOptions | undefined,
        owner: RowMenuAnchorOwner,
      ) {
        releaseCurrent();
        const onRowMenuOpenChange = tree?.onRowMenuOpenChange;
        if (!onRowMenuOpenChange) return;
        const id = nextIdRef.current + 1;
        nextIdRef.current = id;
        anchorRef.current = {
          id,
          sessionId,
          owner,
          release: () => onRowMenuOpenChange(false),
        };
        onRowMenuOpenChange(true);
      },
      close(sessionId: string) {
        const anchor = anchorRef.current;
        if (
          !anchor ||
          anchor.owner !== 'row-menu' ||
          anchor.sessionId !== sessionId
        ) {
          return;
        }
        const current = stateRef.current;
        if (
          current.groupMenuOpeningSessionRef.current === sessionId ||
          current.groupMenu?.session.sessionId === sessionId ||
          current.detailsDialogTarget?.session.sessionId === sessionId
        ) {
          return;
        }
        anchorRef.current = null;
        anchor.release();
      },
      unmount(sessionId: string) {
        const anchor = anchorRef.current;
        if (
          !anchor ||
          anchor.owner !== 'row-menu' ||
          anchor.sessionId !== sessionId
        ) {
          return;
        }
        anchorRef.current = null;
        anchor.release();
      },
      capture(sessionId: string): number | null {
        const anchor = anchorRef.current;
        return anchor?.owner === 'row-menu' && anchor.sessionId === sessionId
          ? anchor.id
          : null;
      },
      releaseToken(token: number | null) {
        releaseIfCurrent(token);
      },
    }),
    [releaseCurrent, releaseIfCurrent],
  );
}
