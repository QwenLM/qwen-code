/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemDetailsContext,
  WebShellModelPickerOptions,
} from '../model-picker';
import { useWebShellPortalRoot } from '../portalRoot';
import { getShadowAwareActiveElement } from '../utils/dom';
import { ComposerReasoningControls } from './ComposerReasoningControls';
import { ModelPickerContent } from './ModelPickerContent';
import styles from './ModelHoverCard.module.css';
import type { SelectionResult } from './use-composer-effort';
import type { ComposerHoverContent } from './use-composer-hover';

export interface Point {
  x: number;
  y: number;
}

export interface RectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width?: number;
  height?: number;
}

function triangleSign(p1: Point, p2: Point, p3: Point): number {
  return (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
}

function pointInTriangle(pt: Point, v1: Point, v2: Point, v3: Point): boolean {
  const d1 = triangleSign(pt, v1, v2);
  const d2 = triangleSign(pt, v2, v3);
  const d3 = triangleSign(pt, v3, v1);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

export function isMovingTowardCard(
  prev: Point | null,
  curr: Point | null,
  cardRect: RectBox,
  popoverRect: RectBox,
): boolean {
  if (!prev || !curr) return false;
  const cardWidth = cardRect.width ?? cardRect.right - cardRect.left;
  const cardHeight = cardRect.height ?? cardRect.bottom - cardRect.top;
  if (cardWidth <= 0 || cardHeight <= 0) return false;
  const onLeft =
    cardRect.right <= popoverRect.left + 8 && cardRect.left < popoverRect.left;
  const edgeX = onLeft ? cardRect.right : cardRect.left;
  const movingHorizontally = onLeft ? curr.x < prev.x : curr.x > prev.x;
  if (!movingHorizontally) return false;
  const vTop: Point = { x: edgeX, y: cardRect.top - 8 };
  const vBottom: Point = { x: edgeX, y: cardRect.bottom + 8 };
  return pointInTriangle(curr, prev, vTop, vBottom);
}

export function getVisibleHostOverlayRect(
  overlayRoot: HTMLElement | null,
): DOMRect | null {
  if (!overlayRoot) return null;
  const candidates = overlayRoot.querySelectorAll<HTMLElement>('*');
  for (const el of candidates) {
    if (el.hidden || el.style.display === 'contents') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return rect;
    }
  }
  return null;
}

const VIEWPORT_PADDING = 8;
const CARD_OFFSET = 4;
const MIN_SIDE_FIT_WIDTH = 160;
// The anchored popover and composer layout can keep settling for several
// hundred milliseconds after a window resize (CSS transitions plus throttled
// frames), so keep re-syncing until the measured placement inputs stop
// changing instead of latching mid-transition coordinates.
const RESIZE_SYNC_MIN_MS = 400;
const RESIZE_SYNC_MAX_MS = 3000;
const RESIZE_SYNC_QUIET_FRAMES = 4;

export function resolveHoverCardSidePlacement({
  naturalWidth,
  popoverLeft,
  popoverRight,
  minLeft,
  maxRight,
  isRtl,
}: {
  naturalWidth: number;
  popoverLeft: number;
  popoverRight: number;
  minLeft: number;
  maxRight: number;
  isRtl: boolean;
}): {
  side: 'left' | 'right';
  maxWidth: number;
  fitsLeft: boolean;
  fitsRight: boolean;
} {
  const boundaryWidth = Math.max(0, maxRight - minLeft);
  const rightSpace = Math.max(0, maxRight - (popoverRight + CARD_OFFSET));
  const leftSpace = Math.max(0, popoverLeft - CARD_OFFSET - minLeft);
  const fitsRight = naturalWidth <= rightSpace;
  const fitsLeft = naturalWidth <= leftSpace;

  let side: 'left' | 'right' = isRtl ? 'left' : 'right';
  if (side === 'right' && !fitsRight) {
    if (fitsLeft || leftSpace > rightSpace) {
      side = 'left';
    }
  } else if (side === 'left' && !fitsLeft) {
    if (fitsRight || rightSpace > leftSpace) {
      side = 'right';
    }
  }

  const chosenSpace = side === 'left' ? leftSpace : rightSpace;
  const maxWidth =
    chosenSpace < naturalWidth && chosenSpace >= MIN_SIDE_FIT_WIDTH
      ? Math.floor(chosenSpace)
      : Math.floor(boundaryWidth);

  return { side, maxWidth, fitsLeft, fitsRight };
}

export function ModelHoverCard({
  item,
  isSelected,
  rowElement,
  popoverElement,
  collisionBoundary,
  isRtl,
  reasoning,
  busy,
  modelPicker,
  pickerContext,
  overlayRoot,
  scopeKey,
  onSelectEffort,
  onDismiss,
  onPointerEnter,
  onPointerLeave,
  onPointerDownCapture,
  onFocusCapture,
  cardRef,
  onSideChange,
}: {
  item: {
    id: string;
    label: string;
    description?: string;
    disabled?: boolean;
    tooltip?: string;
  };
  isSelected: boolean;
  rowElement: HTMLElement;
  popoverElement: HTMLElement;
  collisionBoundary: HTMLElement | null;
  isRtl: boolean;
  reasoning?: DaemonReasoningControls;
  busy: boolean;
  modelPicker?: WebShellModelPickerOptions;
  pickerContext: Omit<WebShellModelPickerContext, 'overlayContainer'>;
  overlayRoot: HTMLElement | null;
  scopeKey: string;
  onSelectEffort?: (
    modelId: string,
    value: ReasoningSelection,
  ) => SelectionResult;
  onDismiss: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onPointerDownCapture?: () => void;
  onFocusCapture?: () => void;
  cardRef?: (node: HTMLDivElement | null) => void;
  onSideChange?: (side: 'left' | 'right') => void;
}) {
  const portalRoot = useWebShellPortalRoot();
  const localCardRef = useRef<HTMLDivElement | null>(null);
  const placementKeyRef = useRef('');
  const [customDetailsActive, setCustomDetailsActive] = useState(false);

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      localCardRef.current = node;
      cardRef?.(node);
    },
    [cardRef],
  );

  const detailsContext = useMemo<
    Omit<WebShellModelPickerItemDetailsContext, 'overlayContainer'>
  >(
    () => ({
      ...pickerContext,
      model: {
        id: item.id,
        label: item.label,
        disabled: Boolean(item.disabled),
        tooltip: item.tooltip,
      },
      isSelected,
      hasReasoningControls: Boolean(reasoning),
    }),
    [pickerContext, item, isSelected, reasoning],
  );

  const nativeDetails = item.description ? (
    <>
      <div className={styles.title}>{item.label}</div>
      <p className={styles.description}>{item.description}</p>
    </>
  ) : null;

  const hasMountDetails = Boolean(modelPicker?.mountItemDetails);
  const hasUpper = hasMountDetails
    ? customDetailsActive || Boolean(item.description)
    : Boolean(item.description);
  const hasContent = hasUpper || Boolean(reasoning);

  const updatePosition = useCallback(() => {
    const card = localCardRef.current;
    if (!card || !rowElement.isConnected || !popoverElement.isConnected) return;
    const win = card.ownerDocument.defaultView ?? window;
    const boundary = collisionBoundary?.getBoundingClientRect();
    const minLeft = Math.max(
      VIEWPORT_PADDING,
      (boundary?.left ?? 0) + VIEWPORT_PADDING,
    );
    const maxRight = Math.min(
      win.innerWidth - VIEWPORT_PADDING,
      (boundary?.right ?? win.innerWidth) - VIEWPORT_PADDING,
    );
    const minTop = Math.max(
      VIEWPORT_PADDING,
      (boundary?.top ?? 0) + VIEWPORT_PADDING,
    );
    const maxBottom = Math.min(
      win.innerHeight - VIEWPORT_PADDING,
      (boundary?.bottom ?? win.innerHeight) - VIEWPORT_PADDING,
    );

    const boundaryWidth = Math.max(0, maxRight - minLeft);
    if (boundaryWidth > 0) {
      card.style.setProperty(
        '--hover-card-max-width',
        `${Math.floor(boundaryWidth)}px`,
      );
    } else {
      card.style.removeProperty('--hover-card-max-width');
    }

    const popoverRect = popoverElement.getBoundingClientRect();
    const rowRect = rowElement.getBoundingClientRect();
    const naturalWidth = card.offsetWidth || 304;
    const placement = resolveHoverCardSidePlacement({
      naturalWidth,
      popoverLeft: popoverRect.left,
      popoverRight: popoverRect.right,
      minLeft,
      maxRight,
      isRtl,
    });

    if (placement.maxWidth > 0) {
      card.style.setProperty(
        '--hover-card-max-width',
        `${placement.maxWidth}px`,
      );
    }

    let preferredSide = placement.side;
    let cardWidth = card.offsetWidth || naturalWidth;
    let cardHeight = card.offsetHeight || 160;
    const rightCandidate = popoverRect.right + CARD_OFFSET;
    let leftCandidate = popoverRect.left - cardWidth - CARD_OFFSET;

    let left =
      preferredSide === 'left'
        ? Math.max(minLeft, leftCandidate)
        : Math.max(minLeft, Math.min(maxRight - cardWidth, rightCandidate));
    let top = rowRect.top;

    // Avoid overlapping legacy host overlays when the host has not migrated to mountItemDetails.
    if (!modelPicker?.mountItemDetails) {
      const hostRect = getVisibleHostOverlayRect(overlayRoot);
      if (hostRect) {
        const hostOnRight = hostRect.left >= popoverRect.left;
        if (hostOnRight && preferredSide === 'right') {
          if (placement.fitsLeft) {
            if (boundaryWidth > 0) {
              card.style.setProperty(
                '--hover-card-max-width',
                `${Math.floor(boundaryWidth)}px`,
              );
              cardWidth = card.offsetWidth || naturalWidth;
              cardHeight = card.offsetHeight || 160;
              leftCandidate = popoverRect.left - cardWidth - CARD_OFFSET;
            }
            preferredSide = 'left';
            left = Math.max(minLeft, leftCandidate);
          } else {
            left = Math.max(
              minLeft,
              Math.min(hostRect.left, maxRight - cardWidth),
            );
            top =
              hostRect.bottom + 4 + cardHeight <= maxBottom
                ? hostRect.bottom + 4
                : Math.max(minTop, hostRect.top - cardHeight - 4);
          }
        } else if (!hostOnRight && preferredSide === 'left') {
          if (placement.fitsRight) {
            if (boundaryWidth > 0) {
              card.style.setProperty(
                '--hover-card-max-width',
                `${Math.floor(boundaryWidth)}px`,
              );
              cardWidth = card.offsetWidth || naturalWidth;
              cardHeight = card.offsetHeight || 160;
            }
            preferredSide = 'right';
            left = Math.max(
              minLeft,
              Math.min(maxRight - cardWidth, rightCandidate),
            );
          } else {
            left = Math.max(
              minLeft,
              Math.min(hostRect.left, maxRight - cardWidth),
            );
            top =
              hostRect.bottom + 4 + cardHeight <= maxBottom
                ? hostRect.bottom + 4
                : Math.max(minTop, hostRect.top - cardHeight - 4);
          }
        }
      }
    }

    const clampedTop = Math.max(
      minTop,
      Math.min(top, Math.max(minTop, maxBottom - cardHeight)),
    );
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(clampedTop)}px`;
    placementKeyRef.current = [
      popoverRect.left,
      popoverRect.top,
      popoverRect.right,
      popoverRect.bottom,
      rowRect.left,
      rowRect.top,
      rowRect.width,
      rowRect.height,
      boundary?.left ?? 0,
      boundary?.top ?? 0,
      boundary?.right ?? 0,
      boundary?.bottom ?? 0,
      win.innerWidth,
      win.innerHeight,
      cardWidth,
      cardHeight,
    ].join('|');
    onSideChange?.(preferredSide);
  }, [
    rowElement,
    popoverElement,
    collisionBoundary,
    isRtl,
    modelPicker?.mountItemDetails,
    overlayRoot,
    onSideChange,
  ]);

  const updatePositionRef = useRef(updatePosition);
  useLayoutEffect(() => {
    updatePositionRef.current = updatePosition;
  }, [updatePosition]);

  useLayoutEffect(() => {
    const win = localCardRef.current?.ownerDocument.defaultView ?? window;
    let resizeFrame = 0;
    const handleResize = () => {
      if (resizeFrame) win.cancelAnimationFrame(resizeFrame);
      const startedAt = win.performance.now();
      let lastKey: string | null = null;
      let stableFrames = 0;
      const sync = () => {
        updatePositionRef.current();
        const key = placementKeyRef.current;
        stableFrames = key === lastKey ? stableFrames + 1 : 0;
        lastKey = key;
        const elapsed = win.performance.now() - startedAt;
        const settled =
          elapsed >= RESIZE_SYNC_MIN_MS &&
          stableFrames >= RESIZE_SYNC_QUIET_FRAMES;
        resizeFrame =
          !settled && elapsed < RESIZE_SYNC_MAX_MS
            ? win.requestAnimationFrame(sync)
            : 0;
      };
      sync();
    };
    win.addEventListener('resize', handleResize);
    return () => {
      win.removeEventListener('resize', handleResize);
      if (resizeFrame) win.cancelAnimationFrame(resizeFrame);
    };
  }, []);

  useLayoutEffect(() => {
    updatePosition();
    let observer: MutationObserver | undefined;
    if (!modelPicker?.mountItemDetails && overlayRoot) {
      observer = new MutationObserver(() => updatePosition());
      observer.observe(overlayRoot, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden', 'style'],
      });
    }
    return () => {
      observer?.disconnect();
    };
  }, [
    updatePosition,
    item.id,
    hasUpper,
    customDetailsActive,
    reasoning,
    modelPicker?.mountItemDetails,
    overlayRoot,
  ]);

  const handleKeyDown: ComponentProps<'div'>['onKeyDown'] = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    const active = getShadowAwareActiveElement(localCardRef.current);
    const shouldRestoreFocus = Boolean(
      active && localCardRef.current?.contains(active),
    );
    onDismiss();
    if (shouldRestoreFocus) rowElement.focus();
  };

  if (!hasMountDetails && !hasContent) {
    return null;
  }

  return createPortal(
    <div
      ref={setRefs}
      role="dialog"
      aria-label={item.label}
      data-web-shell-model-hover-card=""
      data-web-shell-toolbar-popover=""
      className={`${styles.card}${!hasUpper ? ` ${styles.cardReasoningOnly}` : ''} bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10${hasContent ? '' : ` ${styles.cardHidden}`}`}
      hidden={!hasContent}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDownCapture={onPointerDownCapture}
      onFocusCapture={onFocusCapture}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={handleKeyDown}
    >
      {(hasMountDetails || hasUpper) && (
        <div className={styles.upperSection} hidden={!hasUpper}>
          {hasMountDetails ? (
            <ModelPickerContent<WebShellModelPickerItemDetailsContext>
              key={`${scopeKey}\0${item.id}`}
              mount={modelPicker?.mountItemDetails}
              context={detailsContext}
              overlayRoot={overlayRoot}
              revision={modelPicker}
              fallback={nativeDetails}
              className={styles.detailsContent}
              onActiveChange={setCustomDetailsActive}
            />
          ) : (
            nativeDetails
          )}
        </div>
      )}
      {reasoning && (
        <div
          className={`${styles.lowerSection}${
            hasUpper ? ` ${styles.lowerSectionWithDivider}` : ''
          }`}
        >
          <ComposerReasoningControls
            variant="hover-card"
            reasoning={reasoning}
            busy={busy}
            onSelect={
              onSelectEffort
                ? (value) => onSelectEffort(item.id, value)
                : undefined
            }
          />
        </div>
      )}
    </div>,
    portalRoot ?? document.body,
  );
}

export interface HoverCardModelItem {
  id: string;
  label: string;
  description?: string;
  disabled?: boolean;
  tooltip?: string;
  reasoningPreview?: DaemonReasoningControls;
}

export function useModelHoverCard<T extends HoverCardModelItem>({
  hoverEnabled,
  visibleItems,
  activeId,
  currentReasoning,
  effortBusy,
  modelSwitchBusy,
  modelPicker,
  pickerContext,
  overlayRoot,
  scopeKey,
  popoverElement,
  collisionBoundary,
  isRtl,
  onSelectEffort,
  popoverHoverContent,
}: {
  hoverEnabled: boolean;
  visibleItems: readonly T[];
  activeId: string;
  currentReasoning?: DaemonReasoningControls;
  effortBusy: boolean;
  modelSwitchBusy?: boolean;
  modelPicker?: WebShellModelPickerOptions;
  pickerContext?: Omit<WebShellModelPickerContext, 'overlayContainer'>;
  overlayRoot: HTMLElement | null;
  scopeKey: string;
  popoverElement: HTMLDivElement | null;
  collisionBoundary: HTMLElement | null;
  isRtl: boolean;
  onSelectEffort?: (
    modelId: string,
    value: ReasoningSelection,
  ) => SelectionResult;
  popoverHoverContent?: ComposerHoverContent;
}) {
  const [hovered, setHovered] = useState<{
    id: string;
    rowElement: HTMLElement;
  } | null>(null);
  const hoverCardElRef = useRef<HTMLDivElement | null>(null);
  const hoverCardSideRef = useRef<'left' | 'right'>(isRtl ? 'left' : 'right');
  const prevPointerRef = useRef<Point | null>(null);
  const lastPointerRef = useRef<Point | null>(null);
  const openHoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const closeHoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const hoveredItem =
    hoverEnabled && hovered
      ? visibleItems.find((item) => item.id === hovered.id && !item.disabled)
      : undefined;
  const hoveredReasoning = hoveredItem
    ? hoveredItem.id === activeId
      ? currentReasoning
      : hoveredItem.reasoningPreview
    : undefined;

  const clearHoverTimers = useCallback(() => {
    clearTimeout(openHoverTimerRef.current);
    openHoverTimerRef.current = undefined;
    clearTimeout(closeHoverTimerRef.current);
    closeHoverTimerRef.current = undefined;
  }, []);

  const dismissHoverCard = useCallback(() => {
    clearHoverTimers();
    setHovered(null);
  }, [clearHoverTimers]);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);

  useEffect(() => {
    if (!hoverEnabled) dismissHoverCard();
  }, [hoverEnabled, dismissHoverCard]);

  useEffect(() => {
    if (!hovered) return;
    if (!hoveredItem || !hovered.rowElement.isConnected) {
      dismissHoverCard();
    }
  }, [hovered, hoveredItem, dismissHoverCard]);

  const scheduleHoverOpen = useCallback(
    (id: string, rowElement: HTMLElement) => {
      if (!hoverEnabled) return;
      clearTimeout(closeHoverTimerRef.current);
      closeHoverTimerRef.current = undefined;
      clearTimeout(openHoverTimerRef.current);
      openHoverTimerRef.current = undefined;
      if (hovered?.id === id && hovered.rowElement === rowElement) return;

      const cardRect = hoverCardElRef.current?.getBoundingClientRect();
      const popoverRect = popoverElement?.getBoundingClientRect();
      const aimingAtCard =
        Boolean(hovered && cardRect && popoverRect) &&
        isMovingTowardCard(
          prevPointerRef.current,
          lastPointerRef.current,
          cardRect!,
          popoverRect!,
        );

      if (hovered && !aimingAtCard) {
        setHovered({ id, rowElement });
        return;
      }
      const delay = aimingAtCard ? 180 : 60;
      openHoverTimerRef.current = setTimeout(() => {
        openHoverTimerRef.current = undefined;
        if (!rowElement.isConnected) return;
        if (popoverElement) {
          const popRect = popoverElement.getBoundingClientRect();
          const rowRect = rowElement.getBoundingClientRect();
          if (
            popRect.height > 0 &&
            rowRect.height > 0 &&
            (rowRect.bottom <= popRect.top || rowRect.top >= popRect.bottom)
          ) {
            return;
          }
        }
        setHovered({ id, rowElement });
      }, delay);
    },
    [hoverEnabled, hovered, popoverElement],
  );

  const handleListScroll = useCallback(() => {
    if (hovered) dismissHoverCard();
  }, [hovered, dismissHoverCard]);

  const handleHoverCardRef = useCallback((node: HTMLDivElement | null) => {
    hoverCardElRef.current = node;
  }, []);

  const handleHoverCardSideChange = useCallback((side: 'left' | 'right') => {
    hoverCardSideRef.current = side;
  }, []);

  const scheduleHoverClose = useCallback(() => {
    clearTimeout(openHoverTimerRef.current);
    openHoverTimerRef.current = undefined;
    clearTimeout(closeHoverTimerRef.current);
    closeHoverTimerRef.current = setTimeout(() => {
      closeHoverTimerRef.current = undefined;
      setHovered(null);
    }, 160);
  }, []);

  const handleFocusRow = useCallback(
    (id: string, rowElement: HTMLElement) => {
      if (!hoverEnabled) return;
      const target = visibleItems.find((item) => item.id === id);
      if (!target || target.disabled) return;
      const targetReasoning =
        id === activeId ? currentReasoning : target.reasoningPreview;
      if (
        !modelPicker?.mountItemDetails &&
        !target.description &&
        !targetReasoning
      ) {
        return;
      }
      clearHoverTimers();
      setHovered({ id, rowElement });
    },
    [
      hoverEnabled,
      visibleItems,
      activeId,
      currentReasoning,
      modelPicker?.mountItemDetails,
      clearHoverTimers,
    ],
  );

  const handleRowKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (!hoverEnabled) return;
      const targetKey =
        hoverCardSideRef.current === 'left' ? 'ArrowLeft' : 'ArrowRight';
      if (event.key !== targetKey) return;
      const effortButton =
        hoverCardElRef.current?.querySelector<HTMLButtonElement>(
          '[data-web-shell-effort]:not(:disabled)',
        );
      if (!effortButton) return;
      event.preventDefault();
      effortButton.focus();
    },
    [hoverEnabled],
  );

  const handleCardPointerEnter = useCallback(() => {
    clearTimeout(closeHoverTimerRef.current);
    closeHoverTimerRef.current = undefined;
    clearTimeout(openHoverTimerRef.current);
    openHoverTimerRef.current = undefined;
  }, []);

  const handleEscapeKeyDown = useCallback(() => {
    if (
      hovered &&
      getShadowAwareActiveElement(hoverCardElRef.current)?.closest(
        '[data-web-shell-model-hover-card]',
      )
    ) {
      const rowToFocus = hovered.rowElement;
      dismissHoverCard();
      rowToFocus.focus();
      return true;
    }
    return false;
  }, [hovered, dismissHoverCard]);

  const popoverPointerProps = hoverEnabled
    ? {
        onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
          prevPointerRef.current = lastPointerRef.current;
          lastPointerRef.current = { x: event.clientX, y: event.clientY };
        },
        onPointerEnter: () => {
          clearTimeout(closeHoverTimerRef.current);
          closeHoverTimerRef.current = undefined;
        },
        onPointerLeave: scheduleHoverClose,
      }
    : {};

  const hoverCard =
    hoverEnabled &&
    hovered &&
    hoveredItem &&
    popoverElement &&
    pickerContext ? (
      <ModelHoverCard
        item={hoveredItem}
        isSelected={hoveredItem.id === activeId}
        rowElement={hovered.rowElement}
        popoverElement={popoverElement}
        collisionBoundary={collisionBoundary}
        isRtl={isRtl}
        reasoning={hoveredReasoning}
        busy={
          effortBusy ||
          (Boolean(modelSwitchBusy) && hoveredItem.id !== activeId)
        }
        modelPicker={modelPicker}
        pickerContext={pickerContext}
        overlayRoot={overlayRoot}
        scopeKey={scopeKey}
        onSelectEffort={onSelectEffort}
        onDismiss={dismissHoverCard}
        onPointerEnter={() => {
          popoverHoverContent?.onPointerEnter?.();
          handleCardPointerEnter();
        }}
        onPointerLeave={() => {
          popoverHoverContent?.onPointerLeave?.();
          scheduleHoverClose();
        }}
        onPointerDownCapture={popoverHoverContent?.onPointerDownCapture}
        onFocusCapture={popoverHoverContent?.onFocusCapture}
        cardRef={handleHoverCardRef}
        onSideChange={handleHoverCardSideChange}
      />
    ) : null;

  const rowHoverProps = hoverEnabled
    ? {
        onHoverRow: scheduleHoverOpen,
        onFocusRow: handleFocusRow,
        onClearHover: dismissHoverCard,
        onRowKeyDown: handleRowKeyDown,
      }
    : {};

  return {
    dismissHoverCard,
    handleListScroll,
    handleEscapeKeyDown,
    popoverPointerProps,
    rowHoverProps,
    hoverCard,
  };
}
