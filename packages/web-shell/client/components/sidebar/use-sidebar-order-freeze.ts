import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

interface FrozenOrderState {
  resetKey: string;
  ids: readonly string[];
}

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Reorders `sessions` to match a previously captured ID order while keeping
 * each session's latest data (running spinner, status icon, title, PR badge).
 * Sessions removed from `sessions` are omitted; newly arrived sessions (such
 * as Load more pages) are appended in their incoming order so visible rows
 * above them never shift.
 */
export function stabilizeSessionOrder<T extends { sessionId: string }>(
  sessions: readonly T[],
  frozenIds: readonly string[] | null,
): T[] {
  if (frozenIds === null || sessions.length < 2) return [...sessions];
  const frozenIndex = new Map<string, number>();
  for (let i = 0; i < frozenIds.length; i += 1) {
    const id = frozenIds[i]!;
    if (!frozenIndex.has(id)) frozenIndex.set(id, i);
  }
  const retained: Array<{ session: T; index: number }> = [];
  const appended: T[] = [];
  for (const session of sessions) {
    const index = frozenIndex.get(session.sessionId);
    if (index === undefined) {
      appended.push(session);
    } else {
      retained.push({ session, index });
    }
  }
  retained.sort((left, right) => left.index - right.index);
  return [...retained.map((entry) => entry.session), ...appended];
}

/**
 * True when the user has scrolled past the top of `listEl` and is actively
 * viewing rows inside it (rather than resting at its top edge or having
 * scrolled completely past it to a later workspace).
 */
export function isElementScrolledPastScrollerTop(
  listEl: HTMLElement | null,
  scrollerEl: HTMLElement | null,
): boolean {
  if (!listEl || !scrollerEl || scrollerEl.scrollTop <= 0) return false;
  const listRect = listEl.getBoundingClientRect();
  const scrollerRect = scrollerEl.getBoundingClientRect();
  if (listRect.height <= 0 || scrollerRect.height <= 0) return false;
  return listRect.top < scrollerRect.top && listRect.bottom > scrollerRect.top;
}

export function findScrollContainer(element: HTMLElement): HTMLElement | null {
  const sidebarBody = element.closest<HTMLElement>(
    '[data-web-shell-sidebar-body]',
  );
  if (sidebarBody) return sidebarBody;
  let current = element.parentElement;
  while (current) {
    const { overflowY } = window.getComputedStyle(current);
    if (
      overflowY === 'auto' ||
      overflowY === 'scroll' ||
      overflowY === 'overlay'
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

export interface UseSidebarOrderFreezeOptions {
  /** Changing this key drops any frozen snapshot so explicit sort/reload changes apply immediately. */
  resetKey: string;
  /** Disable freezing (e.g. while searching or using a fixed sort like createdAt). */
  disabled?: boolean;
}

/**
 * Freezes live recency reordering of a workspace's session list while the user
 * has scrolled below the top of that list, so sequential processing (send in
 * A1, immediately move to A2/A3) is not disrupted by A1 or its parent family
 * jumping to index 0. Unfreezes automatically when scrolling back to the top.
 */
export function useSidebarOrderFreeze<T extends { sessionId: string }>(
  sessions: readonly T[],
  { resetKey, disabled = false }: UseSidebarOrderFreezeOptions,
): {
  orderedSessions: T[];
  anchorRef: (node: HTMLDivElement | null) => void;
  frozen: boolean;
} {
  const anchorElRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const detachScrollRef = useRef<(() => void) | null>(null);
  const [frozenState, setFrozenState] = useState<FrozenOrderState | null>(null);
  const frozenStateRef = useRef<FrozenOrderState | null>(null);
  const scrolledPastTopRef = useRef(false);
  const sessionsRef = useRef(sessions);
  const resetKeyRef = useRef(resetKey);
  const disabledRef = useRef(disabled);

  const syncScrollState = useCallback(
    (node: HTMLDivElement | null, scroller: HTMLElement | null) => {
      const next =
        !disabledRef.current &&
        isElementScrolledPastScrollerTop(node, scroller);
      scrolledPastTopRef.current = next;
      if (!next) {
        if (frozenStateRef.current !== null) {
          frozenStateRef.current = null;
          setFrozenState(null);
        }
        return;
      }
      const key = resetKeyRef.current;
      if (frozenStateRef.current && frozenStateRef.current.resetKey === key) {
        return;
      }
      const current = sessionsRef.current;
      if (current.length === 0) return;
      const nextState: FrozenOrderState = {
        resetKey: key,
        ids: current.map((session) => session.sessionId),
      };
      frozenStateRef.current = nextState;
      setFrozenState(nextState);
    },
    [],
  );

  const bindScrollListener = useCallback(
    (node: HTMLDivElement | null) => {
      detachScrollRef.current?.();
      detachScrollRef.current = null;
      scrollerRef.current = null;
      if (!node || disabledRef.current) {
        scrolledPastTopRef.current = false;
        return null;
      }
      const scroller = findScrollContainer(node);
      if (!scroller) {
        scrolledPastTopRef.current = false;
        return null;
      }
      scrollerRef.current = scroller;
      const handleScroll = () => syncScrollState(node, scroller);
      scroller.addEventListener('scroll', handleScroll, { passive: true });
      detachScrollRef.current = () => {
        scroller.removeEventListener('scroll', handleScroll);
      };
      return scroller;
    },
    [syncScrollState],
  );

  // Detach only unbinds the DOM listener without clearing frozenState so
  // inline ref wrappers that detach(null) + attach(node) in the same commit
  // preserve the frozen snapshot without bouncing state.
  const anchorRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (anchorElRef.current === node) return;
      anchorElRef.current = node;
      const scroller = bindScrollListener(node);
      if (node) syncScrollState(node, scroller);
    },
    [bindScrollListener, syncScrollState],
  );

  useLayoutEffect(() => {
    sessionsRef.current = sessions;
    resetKeyRef.current = resetKey;
    disabledRef.current = disabled;
    frozenStateRef.current = frozenState;
    if (anchorElRef.current && scrollerRef.current && !disabled) {
      scrolledPastTopRef.current = isElementScrolledPastScrollerTop(
        anchorElRef.current,
        scrollerRef.current,
      );
    }
    if (disabled || !scrolledPastTopRef.current) {
      if (frozenState !== null) {
        frozenStateRef.current = null;
        setFrozenState(null);
      }
      return;
    }
    if (sessions.length === 0) {
      if (frozenState !== null) {
        frozenStateRef.current = null;
        setFrozenState(null);
      }
      return;
    }
    if (!frozenState || frozenState.resetKey !== resetKey) {
      const nextState: FrozenOrderState = {
        resetKey,
        ids: sessions.map((session) => session.sessionId),
      };
      frozenStateRef.current = nextState;
      setFrozenState(nextState);
      return;
    }
    const nextIds = stabilizeSessionOrder(sessions, frozenState.ids).map(
      (session) => session.sessionId,
    );
    if (!sameIdList(frozenState.ids, nextIds)) {
      const nextState: FrozenOrderState = { resetKey, ids: nextIds };
      frozenStateRef.current = nextState;
      setFrozenState(nextState);
    }
  }, [disabled, frozenState, resetKey, sessions]);

  useEffect(() => {
    disabledRef.current = disabled;
    const node = anchorElRef.current;
    const scroller = bindScrollListener(node);
    syncScrollState(node, scroller);
    return () => {
      detachScrollRef.current?.();
      detachScrollRef.current = null;
      scrollerRef.current = null;
    };
  }, [bindScrollListener, disabled, syncScrollState]);

  const activeFrozenIds =
    disabled || !frozenState || frozenState.resetKey !== resetKey
      ? null
      : frozenState.ids;

  const orderedSessions = useMemo(
    () => stabilizeSessionOrder(sessions, activeFrozenIds),
    [activeFrozenIds, sessions],
  );

  return {
    orderedSessions,
    anchorRef,
    frozen: activeFrozenIds !== null,
  };
}
