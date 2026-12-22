/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';

function getBorderBoxBlockSize(
  entry: ResizeObserverEntry,
): number | undefined {
  const borderBox:
    | readonly ResizeObserverSize[]
    | ResizeObserverSize
    | undefined = entry.borderBoxSize;
  if (!borderBox) return undefined;
  if (Array.isArray(borderBox)) {
    const first: ResizeObserverSize | undefined = borderBox[0];
    return first?.blockSize;
  }
  return 'blockSize' in borderBox && typeof borderBox.blockSize === 'number'
    ? borderBox.blockSize
    : undefined;
}

export function useTranscriptRowMeasurements({
  getScrollElement,
  virtual,
  virtualScrollActive,
  interactive,
  plainRowHeights,
  onResize,
  scheduleScrollOverflowReport,
}: {
  getScrollElement: () => HTMLElement | null;
  virtual: boolean;
  interactive: boolean;
  virtualScrollActive: { readonly current: boolean };
  plainRowHeights: { readonly current: Map<string, number> };
  onResize: (el: HTMLElement, entries: ResizeObserverEntry[]) => void;
  scheduleScrollOverflowReport: () => void;
}) {
  // The resize subscription rebinds on send. Keep visibility independent so
  // appending a prompt never invalidates the styles of every previous row.
  const distantRows = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    const el = getScrollElement();
    if (
      !el ||
      virtual ||
      !interactive ||
      typeof IntersectionObserver === 'undefined' ||
      !window.CSS?.supports('content-visibility', 'auto')
    ) {
      return;
    }
    // Release paint containment before menus and focus rings enter view.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (target instanceof HTMLElement) {
            target.style.contentVisibility = isIntersecting ? '' : 'auto';
          }
        }
      },
      { root: el, rootMargin: '800px 0px' },
    );
    distantRows.current = observer;
    return () => {
      observer.disconnect();
      distantRows.current = null;
      for (const row of Array.from(el.children)) {
        if (row instanceof HTMLElement && row.dataset.messageRowKey) {
          row.style.removeProperty('content-visibility');
          row.style.removeProperty('contain-intrinsic-block-size');
        }
      }
    };
  }, [getScrollElement, interactive, virtual]);

  useEffect(() => {
    const el = getScrollElement();
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      if (!virtualScrollActive.current) {
        for (const entry of entries) {
          const key = entry.target.getAttribute('data-message-row-key');
          const height = getBorderBoxBlockSize(entry);
          if (key && height !== undefined) {
            plainRowHeights.current.set(key, height);
            const row = entry.target;
            if (
              distantRows.current &&
              row instanceof HTMLElement &&
              row.hasAttribute('data-web-shell-message-row') &&
              entry.contentRect.height > 0
            ) {
              row.style.containIntrinsicBlockSize = `auto ${entry.contentRect.height}px`;
              distantRows.current.observe(row);
            }
          }
        }
      }
      onResize(el, entries);
    });
    observer.observe(el);
    for (const child of Array.from(el.children)) {
      observer.observe(child);
    }
    const mutationObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node instanceof HTMLElement) observer.observe(node);
        }
        for (const node of Array.from(mutation.removedNodes)) {
          if (!(node instanceof HTMLElement)) continue;
          observer.unobserve(node);
          distantRows.current?.unobserve(node);
          const key = node.dataset.messageRowKey;
          if (key && !virtualScrollActive.current) {
            plainRowHeights.current.delete(key);
          }
        }
      }
      scheduleScrollOverflowReport();
    });
    mutationObserver.observe(el, { childList: true });
    scheduleScrollOverflowReport();
    return () => {
      observer.disconnect();
      mutationObserver.disconnect();
    };
  }, [
    getScrollElement,
    interactive,
    onResize,
    plainRowHeights,
    scheduleScrollOverflowReport,
    virtual,
    virtualScrollActive,
  ]);
}
