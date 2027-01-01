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

import { revealTableMatch, tableWindows } from '../utils/table-copy-spacers';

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

// scrollIntoView on a sticky header also moves the table vertically.
function revealTableColumn(
  table: HTMLElement,
  cell: HTMLTableCellElement,
  rect: DOMRect,
) {
  const frozen = table.querySelector<HTMLTableCellElement>(
    'thead th[data-frozen-column]',
  );
  if (frozen?.cellIndex === cell.cellIndex) return;
  let { left, right } = table.getBoundingClientRect();
  if (frozen) {
    const edge = frozen.getBoundingClientRect();
    if (getComputedStyle(table).direction === 'rtl') right = edge.left;
    else left = edge.right;
  }
  if (rect.left < left || rect.right > right) {
    table.scrollLeft += rect.left + rect.width / 2 - (left + right) / 2;
  }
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
    let alignedCell: Element | null = null;
    let retries = 0;
    const retry = () => {
      if (++retries > 8) return;
      // Allow ResizeObserver to commit the next measured window.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(reveal);
      });
    };
    const reveal = () => {
      if (
        !row.isConnected ||
        scrollGeneration.current !== flashTarget.scrollGeneration ||
        userScrollGeneration.current !== flashTarget.userScrollGeneration
      ) {
        return;
      }
      const body =
        row.querySelector<HTMLElement>(
          '[data-markdown-source="assistant"], [data-web-shell-user-bubble]',
        ) ?? row;
      const projected = revealTableMatch(body, searchMatch);
      // A second measurement may evict the target again. A DOM-only lookup
      // would then highlight a different occurrence in the current window.
      if (projected === true) return retry();
      const target =
        projected || findConversationSearchRange(body, searchMatch);
      if (!target) return;
      const start = target.startContainer.parentElement;
      const table = start?.closest<HTMLElement>('[data-row-window]');
      const cell = table && start?.closest<HTMLTableCellElement>('td, th');
      if (cell?.tagName === 'TD' && cell !== alignedCell) {
        alignedCell = cell;
        cell.scrollIntoView?.({ block: 'center', inline: 'center' });
        return retry();
      }
      const rect =
        Array.from(target.getClientRects()).find((entry) => entry.height > 0) ??
        target.getBoundingClientRect();
      if (rect && rect.height > 0) {
        let center = rect.top + rect.height / 2;
        if (table && cell) revealTableColumn(table, cell, rect);
        if (table && cell?.tagName === 'TD') {
          const clamp = start?.closest('[data-overflow-tooltip="cell"]');
          if (clamp && rect.bottom > clamp.getBoundingClientRect().bottom) {
            tableWindows.get(table)?.expand();
            alignedCell = null;
            return retry();
          }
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
      revealedSearchTarget.current = flashTarget;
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
