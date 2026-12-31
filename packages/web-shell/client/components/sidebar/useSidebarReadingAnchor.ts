/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useCallback, useRef } from 'react';
import { getShadowAwareActiveElement } from '../../utils/dom';
import workspaceStyles from './WorkspaceSection.module.css';
import styles from './WebShellSidebar.module.css';

function watchReadingPosition(body: HTMLDivElement) {
  const doc = body.ownerDocument;
  let anchor: { row: HTMLElement; top: number; scroll: number } | undefined;
  let dragging = false;
  let dragSource: Element | null = null;
  const activeElement = () => getShadowAwareActiveElement(body);
  const clearStaleDrag = () => {
    if (dragging && dragSource && !dragSource.isConnected) {
      dragging = false;
      dragSource = null;
      return true;
    }
    return false;
  };

  function capture(target?: EventTarget | null) {
    clearStaleDrag();
    anchor = undefined;
    if (dragging) return;
    const bounds = body.getBoundingClientRect();
    const root = body.getRootNode();
    const hitTest = (x: number, y: number) =>
      root instanceof ShadowRoot && typeof root.elementFromPoint === 'function'
        ? root.elementFromPoint(x, y)
        : doc.elementFromPoint?.(x, y);
    function remember(element: EventTarget | null) {
      if (!(element instanceof Element)) return false;
      const row = element.closest<HTMLElement>(
        `.${styles.sessionRow}, .${workspaceStyles.sessionItemReadOnly}`,
      );
      if (!row || !body.contains(row)) return false;
      const rect = row.getBoundingClientRect();
      if (
        !rect.height ||
        rect.bottom <= bounds.top ||
        rect.top >= bounds.bottom
      )
        return false;
      anchor = { row, top: rect.top - bounds.top, scroll: body.scrollTop };
      return true;
    }
    if (target && remember(target)) return;
    if (body.scrollTop <= 0 || !bounds.height) return;
    // Probe below sticky headers, then past gaps, independent of catalog size.
    for (const offset of [48, 80, bounds.height / 2]) {
      if (offset >= bounds.height) continue;
      if (
        remember(hitTest(bounds.left + bounds.width / 2, bounds.top + offset))
      )
        return;
    }
  }

  // Secondary workspace lists can commit independently of WebShellSidebar.
  const observer = new MutationObserver(() => {
    if (clearStaleDrag() && !anchor) capture();
    if (!anchor) return;
    const { row, top, scroll } = anchor;
    if (body.scrollTop !== scroll || !body.contains(row)) {
      capture();
      return;
    }
    // SessionList glides from the old position. Measure the destination instead.
    if (row.dataset.sessionReorder) {
      for (const animation of row.getAnimations()) {
        if (
          animation.effect instanceof KeyframeEffect &&
          animation.effect.getKeyframes().some((frame) => frame.transform)
        )
          animation.finish();
      }
    }
    const rect = row.getBoundingClientRect();
    if (!rect.height) {
      capture();
      return;
    }
    const bounds = body.getBoundingClientRect();
    // A bulk reorder must not drag the top viewport after a passive hover.
    if (
      scroll === 0 &&
      rect.top >= bounds.bottom &&
      !row.contains(activeElement())
    ) {
      anchor = undefined;
      return;
    }
    const delta = rect.top - bounds.top - top;
    if (Math.abs(delta) >= 1) {
      body.scrollTop = scroll + delta;
      anchor.scroll = body.scrollTop;
      if (Math.abs(scroll + delta - anchor.scroll) >= 1) capture();
    }
  });
  observer.observe(body, { childList: true, subtree: true });
  const controller = new AbortController();
  const options = { signal: controller.signal };
  body.addEventListener(
    'scroll',
    () => {
      if (anchor?.scroll !== body.scrollTop) capture();
    },
    options,
  );
  body.addEventListener(
    'pointerover',
    (event) => {
      if (event.pointerType !== 'touch') capture(event.target);
    },
    options,
  );
  body.addEventListener(
    'pointerleave',
    () => capture(activeElement()),
    options,
  );
  let resume = 0;
  body.addEventListener(
    'click',
    () => {
      anchor = undefined;
      cancelAnimationFrame(resume);
      resume = requestAnimationFrame(() => capture(activeElement()));
    },
    { ...options, capture: true },
  );
  body.addEventListener('focusin', (event) => capture(event.target), options);
  body.addEventListener('focusout', () => capture(), options);
  body.addEventListener(
    'dragstart',
    (event) => {
      dragSource = event.target instanceof Element ? event.target : null;
      dragging = true;
      anchor = undefined;
    },
    options,
  );
  body.addEventListener(
    'dragend',
    () => {
      dragging = false;
      dragSource = null;
      capture();
    },
    options,
  );
  capture(activeElement());
  return () => {
    cancelAnimationFrame(resume);
    controller.abort();
    observer.disconnect();
  };
}

export function useSidebarReadingAnchor(scope: string | null) {
  const cleanup = useRef<(() => void) | undefined>(undefined);
  return useCallback(
    (body: HTMLDivElement | null) => {
      cleanup.current?.();
      cleanup.current =
        body && scope !== null ? watchReadingPosition(body) : undefined;
    },
    [scope],
  );
}
