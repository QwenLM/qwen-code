/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { SessionTreeRenderOptions } from './sessionTree';

interface FollowUpTarget {
  session: { sessionId: string };
}

interface AnchorEntry {
  id: number;
  sessionId: string;
  release: () => void;
}

interface HoldEntry {
  anchorId: number;
}

export function useRowMenuAnchor(
  groupMenu: FollowUpTarget | null,
  detailsDialogTarget: FollowUpTarget | null,
  actionSheetTarget: FollowUpTarget | null,
) {
  const anchorRef = useRef<AnchorEntry | null>(null);
  const holdsRef = useRef(new Map<number, HoldEntry>());
  const nextAnchorIdRef = useRef(0);
  const nextTokenRef = useRef(0);
  const groupTokenRef = useRef<number | null>(null);
  const detailsTokenRef = useRef<number | null>(null);
  const actionSheetTokenRef = useRef<number | null>(null);

  const releaseAnchor = useCallback(() => {
    const anchor = anchorRef.current;
    anchorRef.current = null;
    anchor?.release();
  }, []);

  const releaseToken = useCallback(
    (token: number | null) => {
      if (token === null) return;
      const hold = holdsRef.current.get(token);
      if (!hold) return;
      holdsRef.current.delete(token);
      if (groupTokenRef.current === token) groupTokenRef.current = null;
      if (detailsTokenRef.current === token) detailsTokenRef.current = null;
      if (actionSheetTokenRef.current === token) {
        actionSheetTokenRef.current = null;
      }
      const anchor = anchorRef.current;
      if (!anchor || anchor.id !== hold.anchorId) return;
      for (const entry of holdsRef.current.values()) {
        if (entry.anchorId === anchor.id) return;
      }
      releaseAnchor();
    },
    [releaseAnchor],
  );

  const retain = useCallback((sessionId: string): number | null => {
    const anchor = anchorRef.current;
    if (!anchor || anchor.sessionId !== sessionId) return null;
    const token = nextTokenRef.current + 1;
    nextTokenRef.current = token;
    holdsRef.current.set(token, { anchorId: anchor.id });
    return token;
  }, []);

  const open = useCallback(
    (sessionId: string, tree?: SessionTreeRenderOptions): number | null => {
      const onRowMenuOpenChange = tree?.onRowMenuOpenChange;
      if (!onRowMenuOpenChange) return null;
      let anchor = anchorRef.current;
      if (!anchor || anchor.sessionId !== sessionId) {
        const previous = anchorRef.current;
        anchorRef.current = null;
        previous?.release();
        const id = nextAnchorIdRef.current + 1;
        nextAnchorIdRef.current = id;
        anchor = {
          id,
          sessionId,
          release: () => onRowMenuOpenChange(false),
        };
        anchorRef.current = anchor;
      } else {
        anchor.release = () => onRowMenuOpenChange(false);
      }
      const token = nextTokenRef.current + 1;
      nextTokenRef.current = token;
      holdsRef.current.set(token, { anchorId: anchor.id });
      onRowMenuOpenChange(true);
      return token;
    },
    [],
  );

  useEffect(() => {
    if (groupMenu) return;
    const token = groupTokenRef.current;
    groupTokenRef.current = null;
    releaseToken(token);
  }, [groupMenu, releaseToken]);

  useEffect(() => {
    if (detailsDialogTarget) return;
    const token = detailsTokenRef.current;
    detailsTokenRef.current = null;
    releaseToken(token);
  }, [detailsDialogTarget, releaseToken]);

  useEffect(() => {
    if (actionSheetTarget) return;
    const token = actionSheetTokenRef.current;
    actionSheetTokenRef.current = null;
    if (token !== null) {
      window.setTimeout(() => releaseToken(token), 0);
    }
  }, [actionSheetTarget, releaseToken]);

  return useMemo(
    () => ({
      open,
      release: releaseToken,
      holdGroup(sessionId: string): number | null {
        const token = retain(sessionId);
        groupTokenRef.current = token;
        return token;
      },
      cancelGroup() {
        const token = groupTokenRef.current;
        groupTokenRef.current = null;
        releaseToken(token);
      },
      holdDetails(sessionId: string): number | null {
        const token = retain(sessionId);
        detailsTokenRef.current = token;
        return token;
      },
      holdActionSheet(
        sessionId: string,
        tree?: SessionTreeRenderOptions,
      ): number | null {
        const token = open(sessionId, tree);
        actionSheetTokenRef.current = token;
        return token;
      },
      isActive(token: number | null): boolean {
        if (token === null) return false;
        const hold = holdsRef.current.get(token);
        return hold !== undefined && anchorRef.current?.id === hold.anchorId;
      },
    }),
    [open, releaseToken, retain],
  );
}
