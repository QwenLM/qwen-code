import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import type { ConversationSearchMatch } from '../daemon/session/turn-navigation-store';
import {
  findConversationSearchRange,
  highlightConversationSearchRange,
} from './conversation-search-range';

import { revealTableMatch } from '../utils/table-copy-spacers';

export interface LocateFlashTarget {
  messageId: string;
  /** Crossing from paged history into the live list is not an explicit jump. */
  passive?: boolean;
  callId?: string;
  searchMatch?: ConversationSearchMatch;
  /** Persisted records of the intended occurrence, to disambiguate repeats. */
  records?: readonly string[];
}

interface MountedLocateTarget extends LocateFlashTarget {
  rowKey: string;
  scrollGeneration: number;
  userScrollGeneration: number;
}

interface PendingFlashRequest {
  target: LocateFlashTarget;
  rowKey: string;
  generation: number;
  userGeneration: number;
}

interface MessageLocateOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  frozenViewportRef: RefObject<boolean>;
  scrollGeneration: RefObject<number>;
  userScrollGeneration: RefObject<number>;
  useVirtualScroll: boolean;
  virtualItems: VirtualItem[];
  virtualizer: Virtualizer<HTMLElement, Element>;
}

export function shouldAdjustVirtualScrollPosition(
  itemEnd: number,
  scrollOffset: number,
): boolean {
  return itemEnd <= scrollOffset;
}

export function useMessageLocate({
  containerRef,
  frozenViewportRef,
  scrollGeneration,
  userScrollGeneration,
  useVirtualScroll,
  virtualItems,
  virtualizer,
}: MessageLocateOptions) {
  const [flashTarget, setFlashTarget] = useState<MountedLocateTarget | null>(
    null,
  );
  const searchScrollAnchor = useRef<
    { target: MountedLocateTarget; offset: number } | undefined
  >(undefined);
  const revealedSearchTarget = useRef<MountedLocateTarget | null>(null);
  const clearSearchHighlight = useRef<(() => void) | undefined>(undefined);
  const pendingFlashFrame = useRef<number | null>(null);
  const pendingFlashRequest = useRef<PendingFlashRequest | null>(null);

  const cancelPendingFlashFrame = useCallback(() => {
    if (pendingFlashFrame.current !== null) {
      cancelAnimationFrame(pendingFlashFrame.current);
      pendingFlashFrame.current = null;
    }
  }, []);

  const schedulePendingFlash = useCallback(
    (request: PendingFlashRequest) => {
      pendingFlashRequest.current = request;
      pendingFlashFrame.current = requestAnimationFrame(() => {
        pendingFlashFrame.current = null;
        pendingFlashRequest.current = null;
        if (scrollGeneration.current === request.generation) {
          setFlashTarget({
            ...request.target,
            rowKey: request.rowKey,
            scrollGeneration: request.generation,
            userScrollGeneration: request.userGeneration,
          });
        }
      });
    },
    [scrollGeneration],
  );

  const clearFlash = useCallback(() => {
    cancelPendingFlashFrame();
    pendingFlashRequest.current = null;
    clearSearchHighlight.current?.();
    clearSearchHighlight.current = undefined;
    searchScrollAnchor.current = undefined;
    setFlashTarget(null);
  }, [cancelPendingFlashFrame]);

  // A child layout effect can schedule a flash right before StrictMode replays
  // passive effects (setup → cleanup → setup); resume the pending frame after
  // the replay while still cancelling it on real unmount.
  useEffect(() => {
    const pending = pendingFlashRequest.current;
    if (pending && pendingFlashFrame.current === null) {
      schedulePendingFlash(pending);
    }
    return () => cancelPendingFlashFrame();
  }, [cancelPendingFlashFrame, schedulePendingFlash]);

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
    item,
    _delta,
    instance,
  ) => {
    const observedOffset = instance.scrollOffset ?? 0;
    const scrollTop = containerRef.current?.scrollTop ?? observedOffset;
    const anchor = searchScrollAnchor.current;
    // The searched row can still have an estimated height after the text scroll.
    if (
      import.meta.env.MODE !== 'transcript' &&
      anchor &&
      anchor.target.scrollGeneration === scrollGeneration.current &&
      anchor.target.userScrollGeneration === userScrollGeneration.current &&
      (item.key === anchor.target.rowKey ||
        (anchor.offset === scrollTop &&
          Math.abs(scrollTop - observedOffset) >= 1))
    ) {
      return false;
    }
    return shouldAdjustVirtualScrollPosition(item.end, scrollTop);
  };

  // Imperative scroll-to-message (e.g. the floating TodoPanel's "show in
  // transcript" button or reply quote chips) with a brief highlight on the target message.
  useEffect(() => {
    if (!flashTarget) return;
    const timer = setTimeout(() => setFlashTarget(null), 1600);
    const doc = containerRef.current?.ownerDocument;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clearFlash();
    };
    doc?.addEventListener('keydown', onKeyDown);
    return () => {
      clearTimeout(timer);
      doc?.removeEventListener('keydown', onKeyDown);
    };
  }, [clearFlash, containerRef, flashTarget]);

  useLayoutEffect(
    () => () => {
      clearSearchHighlight.current?.();
      clearSearchHighlight.current = undefined;
      searchScrollAnchor.current = undefined;
    },
    [flashTarget],
  );
  useLayoutEffect(() => {
    if (import.meta.env.MODE === 'transcript') return;
    const scroll = containerRef.current;
    const searchMatch = flashTarget?.searchMatch;
    if (!searchMatch || !scroll) return;
    if (revealedSearchTarget.current === flashTarget) return;
    const row = Array.from(
      scroll.querySelectorAll<HTMLElement>('[data-message-row-key]'),
    ).find(
      (candidate) => candidate.dataset.messageRowKey === flashTarget.rowKey,
    );
    if (!row) return;
    let frame: number;
    let requested = false;
    let aligned = false;
    const reveal = () => {
      if (
        !row.isConnected ||
        scrollGeneration.current !== flashTarget.scrollGeneration ||
        userScrollGeneration.current !== flashTarget.userScrollGeneration
      ) {
        return;
      }
      const projected = revealTableMatch(
        row.querySelector<HTMLElement>('[data-markdown-source="assistant"]') ??
          row,
        searchMatch,
      );
      const mountedCell =
        projected instanceof Range &&
        projected.startContainer.parentElement?.closest('[data-row-window] td');
      if (!requested && (projected === true || mountedCell)) {
        if (mountedCell) {
          aligned = true;
          mountedCell.scrollIntoView?.({ block: 'center', inline: 'center' });
        }
        requested = true;
        // Let ResizeObserver commit measured row heights before final alignment.
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(reveal);
        });
        return;
      }
      revealedSearchTarget.current = flashTarget;
      const body = row.querySelector<HTMLElement>(
        '[data-markdown-source="assistant"], [data-web-shell-user-bubble]',
      );
      const range = findConversationSearchRange(body ?? row, searchMatch);
      const target = projected instanceof Range ? projected : range;
      if (!target) return;
      if (!aligned)
        target.startContainer.parentElement
          ?.closest('[data-row-window] td')
          ?.scrollIntoView?.({ block: 'center', inline: 'center' });
      const rect =
        Array.from(target.getClientRects()).find((entry) => entry.height > 0) ??
        target.getBoundingClientRect();
      if (rect && rect.height > 0) {
        const table =
          target.startContainer.parentElement?.closest<HTMLElement>(
            '[data-row-window]',
          );
        let center = rect.top + rect.height / 2;
        if (table && !target.startContainer.parentElement?.closest('thead')) {
          const edge = table.getBoundingClientRect().top + table.clientTop;
          const bottom = edge + table.clientHeight;
          const top = Math.max(
            edge,
            table.querySelector('thead th')?.getBoundingClientRect().bottom ??
              edge,
          );
          if (rect.top < top || rect.bottom > bottom) {
            const before = table.scrollTop;
            table.scrollTop += center - (top + bottom) / 2;
            center -= table.scrollTop - before;
          }
        }
        const offset =
          scroll.scrollTop +
          center -
          scroll.getBoundingClientRect().top -
          scroll.clientHeight / 2;
        if (useVirtualScroll && !frozenViewportRef.current) {
          virtualizer.scrollToOffset(offset);
        } else {
          scroll.scrollTop = offset;
        }
        if (useVirtualScroll) {
          searchScrollAnchor.current = {
            target: flashTarget,
            offset: scroll.scrollTop,
          };
        }
      }
      clearSearchHighlight.current?.();
      clearSearchHighlight.current = highlightConversationSearchRange(target);
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [
    containerRef,
    flashTarget,
    frozenViewportRef,
    scrollGeneration,
    userScrollGeneration,
    useVirtualScroll,
    virtualItems,
    virtualizer,
  ]);

  const flashMessage = useCallback(
    (
      target: LocateFlashTarget,
      rowKey: string,
      generation: number,
      userGeneration: number,
    ) => {
      cancelPendingFlashFrame();
      setFlashTarget(null);
      schedulePendingFlash({
        target,
        rowKey,
        generation,
        userGeneration,
      });
    },
    [cancelPendingFlashFrame, schedulePendingFlash],
  );

  return { flashTarget, flashMessage, clearFlash };
}
