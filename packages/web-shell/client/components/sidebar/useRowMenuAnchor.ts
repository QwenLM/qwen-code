/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { SessionTreeRenderOptions } from './sessionTree';

export function useRowMenuAnchor(
  groupMenuOpeningRef: { current: boolean },
  groupMenu: unknown,
  detailsDialogTarget: unknown,
  actionSheetTarget: unknown,
) {
  const stateRef = useRef({
    groupMenuOpeningRef,
    groupMenu,
    detailsDialogTarget,
    actionSheetTarget,
  });
  stateRef.current = {
    groupMenuOpeningRef,
    groupMenu,
    detailsDialogTarget,
    actionSheetTarget,
  };
  const anchorRef = useRef<{ sessionId: string; release: () => void } | null>(
    null,
  );
  const groupMenuWasOpenRef = useRef(false);
  const dialogWasOpenRef = useRef(false);
  const actionSheetWasOpenRef = useRef(false);

  const releaseCurrent = useCallback(() => {
    const anchor = anchorRef.current;
    anchorRef.current = null;
    anchor?.release();
  }, []);

  useEffect(() => {
    if (groupMenu) {
      groupMenuWasOpenRef.current = true;
    } else if (groupMenuWasOpenRef.current) {
      groupMenuWasOpenRef.current = false;
      releaseCurrent();
    }
    if (detailsDialogTarget) {
      dialogWasOpenRef.current = true;
    } else if (dialogWasOpenRef.current) {
      dialogWasOpenRef.current = false;
      releaseCurrent();
    }
    if (actionSheetTarget) {
      actionSheetWasOpenRef.current = true;
    } else if (actionSheetWasOpenRef.current) {
      actionSheetWasOpenRef.current = false;
      window.setTimeout(() => {
        const current = stateRef.current;
        if (
          !current.actionSheetTarget &&
          !current.detailsDialogTarget &&
          !current.groupMenu
        ) {
          releaseCurrent();
        }
      }, 0);
    }
  }, [actionSheetTarget, detailsDialogTarget, groupMenu, releaseCurrent]);

  return useMemo(
    () => ({
      open(sessionId: string, tree?: SessionTreeRenderOptions) {
        releaseCurrent();
        const onRowMenuOpenChange = tree?.onRowMenuOpenChange;
        if (!onRowMenuOpenChange) return;
        onRowMenuOpenChange(true);
        anchorRef.current = {
          sessionId,
          release: () => onRowMenuOpenChange(false),
        };
      },
      close(sessionId: string, tree?: SessionTreeRenderOptions) {
        const current = stateRef.current;
        if (
          current.groupMenuOpeningRef.current ||
          current.groupMenu !== null ||
          current.detailsDialogTarget !== null
        ) {
          return;
        }
        if (anchorRef.current?.sessionId === sessionId) {
          anchorRef.current = null;
        }
        tree?.onRowMenuOpenChange?.(false);
      },
      unmount(sessionId: string, tree?: SessionTreeRenderOptions) {
        if (anchorRef.current?.sessionId === sessionId) {
          anchorRef.current = null;
        }
        tree?.onRowMenuOpenChange?.(false);
      },
      release(sessionId: string) {
        if (anchorRef.current?.sessionId === sessionId) releaseCurrent();
      },
    }),
    [releaseCurrent],
  );
}
