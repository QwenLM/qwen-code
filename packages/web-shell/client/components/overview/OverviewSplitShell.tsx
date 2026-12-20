/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  getSessionIdentity,
  type OverviewDisplayRow,
  type SessionCard,
} from './overview-model';
import {
  buildSideSessionQueueAnchor,
  clampOverviewSplitRatio,
  OVERVIEW_DEFAULT_SPLIT_RATIO,
  OVERVIEW_MAX_SPLIT_RATIO,
  OVERVIEW_MIN_SPLIT_RATIO,
  OVERVIEW_SIDE_BY_SIDE_MIN_WIDTH,
  readOverviewSplitRatio,
  resolveSideSessionNavigation,
  writeOverviewSplitRatio,
  type OverviewSideSessionQueueAnchor,
} from './overview-side-session-model';
import type { OverviewSideSessionHost } from './overview-side-session-types';
import { OverviewSideSessionPane } from './OverviewSideSessionPane';
import type { OverviewSideSessionController } from './use-overview-side-session';
import styles from './OverviewSideSessionPane.module.css';

const SPLIT_STEP = 0.03;

export function overviewViewport(panel: HTMLDivElement | null) {
  const parent = panel?.parentElement;
  return parent?.hasAttribute('data-overview-resting-list')
    ? parent.parentElement?.parentElement
    : parent;
}

export interface OverviewSplitShellProps {
  preserveList?: boolean;
  /** Whether a side session is currently open. */
  sideOpen: boolean;
  /** Scroll top captured from the resting host scroll container right before opening. */
  capturedScrollTop?: number;
  /** Called with the list column's latest scrollTop when closing back to the resting layout. */
  onRestoreScrollTop?: (scrollTop: number) => void;
  /** Called right after restoring scrollTop when closing from narrow overlay mode. */
  onOverlayClose?: () => void;
  /** Notifies parent when desktop side-by-side compact layout toggles on/off. */
  onSideBySideChange?: (isSideBySide: boolean) => void;
  /** Render the left overview list; receives whether side-by-side compact mode is active. */
  renderList: (options: { isSideBySide: boolean }) => ReactNode;
  /** Render the side session pane; receives whether narrow overlay mode is active. */
  renderSidePane?: (options: { overlay: boolean }) => ReactNode;
}

/**
 * Coordinates the Session Overview resting state (zero extra scroll framing)
 * with the active side-session layout:
 *   - Container width >= 960px: resizable side-by-side split with independent scroll panes.
 *   - Container width < 960px: full-bleed in-panel overlay while keeping the list mounted
 *     underneath so search, filters, group expansion, and scroll position survive.
 */
export function OverviewSplitShell({
  sideOpen,
  preserveList,
  capturedScrollTop,
  onRestoreScrollTop,
  onOverlayClose,
  onSideBySideChange,
  renderList,
  renderSidePane,
}: OverviewSplitShellProps) {
  const { t } = useI18n();
  const shellRef = useRef<HTMLDivElement>(null);
  const listColumnRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const lastListScrollTopRef = useRef(0);
  const wasSideOpenRef = useRef(false);
  const wasOverlayRef = useRef(false);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window === 'undefined'
      ? OVERVIEW_SIDE_BY_SIDE_MIN_WIDTH
      : window.innerWidth,
  );
  const [splitRatio, setSplitRatio] = useState<number>(() =>
    readOverviewSplitRatio(),
  );
  const [dragging, setDragging] = useState(false);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    if (!sideOpen) {
      if (wasSideOpenRef.current) {
        const closedFromOverlay = wasOverlayRef.current;
        wasSideOpenRef.current = false;
        wasOverlayRef.current = false;
        onRestoreScrollTop?.(lastListScrollTopRef.current);
        if (closedFromOverlay) {
          onOverlayClose?.();
        }
      }
      return;
    }
    const listCol = listColumnRef.current;
    if (!wasSideOpenRef.current) {
      wasSideOpenRef.current = true;
      const initialScroll = capturedScrollTop ?? 0;
      lastListScrollTopRef.current = initialScroll;
      if (listCol && initialScroll > 0) {
        listCol.scrollTop = initialScroll;
      }
    }
  }, [capturedScrollTop, onOverlayClose, onRestoreScrollTop, sideOpen]);

  useLayoutEffect(() => {
    if (!sideOpen) return;
    const node = shellRef.current;
    if (!node) return;
    const measure = () => {
      const width = node.getBoundingClientRect().width || node.clientWidth;
      if (width > 0) setContainerWidth(width);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [sideOpen]);

  const effectiveRatio = clampOverviewSplitRatio(splitRatio, containerWidth);
  const isSideBySide =
    sideOpen && containerWidth >= OVERVIEW_SIDE_BY_SIDE_MIN_WIDTH;
  const isOverlay = sideOpen && !isSideBySide;

  useLayoutEffect(() => {
    onSideBySideChange?.(isSideBySide);
  }, [isSideBySide, onSideBySideChange]);

  useLayoutEffect(() => {
    wasOverlayRef.current = isOverlay;
    // Toggle via DOM attribute rather than a JSX prop so React 18 hosts do not
    // warn on the React 19 boolean `inert` prop.
    listColumnRef.current?.toggleAttribute('inert', isOverlay);
  }, [isOverlay, sideOpen]);

  const commitRatio = useCallback(
    (nextRatio: number) => {
      const clamped = clampOverviewSplitRatio(nextRatio, containerWidth);
      setSplitRatio(clamped);
      writeOverviewSplitRatio(clamped);
    },
    [containerWidth],
  );

  const handleSplitterPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const shell = shellRef.current;
      if (!shell) return;
      event.preventDefault();
      const rect = shell.getBoundingClientRect();
      if (rect.width <= 0) return;
      const isRtl =
        typeof getComputedStyle === 'function' &&
        getComputedStyle(shell).direction === 'rtl';
      dragCleanupRef.current?.();
      setDragging(true);
      let latestRatio = effectiveRatio;

      const onMove = (moveEvent: PointerEvent) => {
        const rawOffset = isRtl
          ? rect.right - moveEvent.clientX
          : moveEvent.clientX - rect.left;
        latestRatio = clampOverviewSplitRatio(
          rawOffset / rect.width,
          rect.width,
        );
        setSplitRatio(latestRatio);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };
      const onUp = () => {
        cleanup();
        setDragging(false);
        writeOverviewSplitRatio(latestRatio);
      };
      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [effectiveRatio],
  );

  const handleSplitterKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const shell = shellRef.current;
      const isRtl =
        shell &&
        typeof getComputedStyle === 'function' &&
        getComputedStyle(shell).direction === 'rtl';
      const direction = isRtl ? -1 : 1;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        commitRatio(effectiveRatio - SPLIT_STEP * direction);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        commitRatio(effectiveRatio + SPLIT_STEP * direction);
      } else if (event.key === 'Home') {
        event.preventDefault();
        commitRatio(OVERVIEW_MIN_SPLIT_RATIO);
      } else if (event.key === 'End') {
        event.preventDefault();
        commitRatio(OVERVIEW_MAX_SPLIT_RATIO);
      }
    },
    [commitRatio, effectiveRatio],
  );

  useEffect(() => {
    if (!sideOpen) {
      dragCleanupRef.current?.();
      setDragging(false);
    }
  }, [sideOpen]);

  // When closed, render the overview directly without an extra scroll wrapper
  // so existing full-width resting density, sticky footer observation, and
  // narrow horizontal table scrolling remain pixel-identical.
  if (!sideOpen || !renderSidePane) {
    const list = renderList({ isSideBySide: false });
    // Keep the same React parents for manual results without adding scroll boxes.
    return preserveList ? (
      <div className="contents">
        <div
          ref={listColumnRef}
          className="contents"
          data-overview-resting-list
        >
          {list}
        </div>
      </div>
    ) : (
      <>{list}</>
    );
  }

  return (
    <div
      ref={shellRef}
      className={styles.splitShell}
      data-web-shell-overview-split="true"
      data-web-shell-overview-split-mode={isSideBySide ? 'split' : 'overlay'}
    >
      <div
        ref={listColumnRef}
        className={
          isSideBySide
            ? `${styles.listColumn} ${styles.listColumnSplit}`
            : styles.listColumn
        }
        style={
          isSideBySide
            ? { width: `${(effectiveRatio * 100).toFixed(2)}%` }
            : undefined
        }
        aria-hidden={isOverlay || undefined}
        onScroll={(event) => {
          lastListScrollTopRef.current = event.currentTarget.scrollTop;
        }}
        data-web-shell-overview-list-column
      >
        {renderList({ isSideBySide })}
      </div>
      {isSideBySide && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('sessionsOverview.sidePaneResize')}
          aria-valuemin={Math.round(OVERVIEW_MIN_SPLIT_RATIO * 100)}
          aria-valuemax={Math.round(OVERVIEW_MAX_SPLIT_RATIO * 100)}
          aria-valuenow={Math.round(effectiveRatio * 100)}
          className={
            dragging
              ? `${styles.splitter} ${styles.splitterDragging}`
              : styles.splitter
          }
          data-web-shell-overview-splitter
          onPointerDown={handleSplitterPointerDown}
          onKeyDown={handleSplitterKeyDown}
          onDoubleClick={() => commitRatio(OVERVIEW_DEFAULT_SPLIT_RATIO)}
        />
      )}
      <div className={isOverlay ? styles.sideOverlay : styles.sideColumn}>
        {renderSidePane({ overlay: isOverlay })}
      </div>
    </div>
  );
}

export interface OverviewWithSideSessionProps {
  preserveList?: boolean;
  sideSession: OverviewSideSessionController;
  host?: OverviewSideSessionHost;
  displayRows: readonly OverviewDisplayRow[];
  cardsById: ReadonlyMap<string, SessionCard>;
  sessionByIdentity: ReadonlyMap<string, DaemonSessionSummary>;
  registeredWorkspaces?: readonly DaemonWorkspaceCapability[];
  scopeByWorkspace: boolean;
  panelRef: RefObject<HTMLDivElement | null>;
  onOpenFullScreen: (card: SessionCard) => void;
  onOpenInNewTab: (sessionIds: string[]) => void;
  children: ReactNode;
}

function areQueueAnchorsEqual(
  a: OverviewSideSessionQueueAnchor | null,
  b: OverviewSideSessionQueueAnchor | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.identity !== b.identity ||
    a.precedingIds.length !== b.precedingIds.length ||
    a.followingIds.length !== b.followingIds.length
  ) {
    return false;
  }
  for (let i = 0; i < a.precedingIds.length; i += 1) {
    if (a.precedingIds[i] !== b.precedingIds[i]) return false;
  }
  for (let i = 0; i < a.followingIds.length; i += 1) {
    if (a.followingIds[i] !== b.followingIds[i]) return false;
  }
  return true;
}

function findActiveTitleButtonIndex(panel: HTMLElement | null): number | null {
  if (!panel) return null;
  const buttons = panel.querySelectorAll<HTMLElement>(
    '[data-web-shell-session-title]',
  );
  for (let i = 0; i < buttons.length; i += 1) {
    if (buttons[i]!.getAttribute('aria-current') === 'true') {
      return i;
    }
  }
  return null;
}

function findReturnTargetRow(
  panel: HTMLElement,
  identity: string,
  lastLabel: string | null,
  lastRowIndex: number | null,
): HTMLElement | null {
  const rowCandidates = panel.querySelectorAll<HTMLElement>(
    '[data-web-shell-overview-row-id]',
  );
  for (const candidate of rowCandidates) {
    if (candidate.getAttribute('data-web-shell-overview-row-id') === identity) {
      return candidate;
    }
  }

  const currentEl = panel.querySelector<HTMLElement>('[aria-current="true"]');
  if (currentEl) {
    return (
      currentEl.closest<HTMLElement>('[data-web-shell-overview-row-id], tr') ??
      currentEl
    );
  }

  if (lastRowIndex !== null) {
    const buttons = panel.querySelectorAll<HTMLElement>(
      '[data-web-shell-session-title]',
    );
    const button = buttons[lastRowIndex];
    if (button && (lastLabel === null || button.textContent === lastLabel)) {
      return button.closest<HTMLElement>('tr') ?? button;
    }
  }

  return null;
}

function isElementVisibleInViewport(
  element: HTMLElement,
  viewport: HTMLElement | null,
): boolean {
  const elemRect = element.getBoundingClientRect();
  if (elemRect.height <= 0) return false;
  const winHeight = typeof window !== 'undefined' ? window.innerHeight : 0;
  if (viewport) {
    const viewRect = viewport.getBoundingClientRect();
    if (viewRect.height > 0) {
      const visibleTop = Math.max(viewRect.top, 0);
      const visibleBottom =
        winHeight > 0 ? Math.min(viewRect.bottom, winHeight) : viewRect.bottom;
      return elemRect.top >= visibleTop && elemRect.bottom <= visibleBottom;
    }
  }
  if (winHeight > 0) {
    return elemRect.top >= 0 && elemRect.bottom <= winHeight;
  }
  return false;
}

export function OverviewWithSideSession({
  preserveList,
  sideSession,
  host,
  displayRows,
  cardsById,
  sessionByIdentity,
  registeredWorkspaces,
  scopeByWorkspace,
  panelRef,
  onOpenFullScreen,
  onOpenInNewTab,
  children,
}: OverviewWithSideSessionProps) {
  const [queueAnchor, setQueueAnchor] =
    useState<OverviewSideSessionQueueAnchor | null>(null);
  const activeIdentity = sideSession.sideOpen
    ? sideSession.activeIdentity
    : null;
  const currentAnchor = useMemo(
    () => buildSideSessionQueueAnchor(displayRows, activeIdentity),
    [displayRows, activeIdentity],
  );
  useLayoutEffect(() => {
    setQueueAnchor((prev) => {
      if (!activeIdentity) return null;
      if (currentAnchor) {
        return areQueueAnchorsEqual(prev, currentAnchor) ? prev : currentAnchor;
      }
      return prev?.identity === activeIdentity ? prev : null;
    });
  }, [activeIdentity, currentAnchor]);
  const effectiveAnchor =
    currentAnchor ??
    (queueAnchor?.identity === activeIdentity ? queueAnchor : null);
  const navigation = useMemo(
    () =>
      resolveSideSessionNavigation(
        displayRows,
        activeIdentity,
        effectiveAnchor,
      ),
    [displayRows, activeIdentity, effectiveAnchor],
  );
  const displayRowsRef = useRef(displayRows);
  displayRowsRef.current = displayRows;
  const openedIdentityRef = useRef<string | null>(null);
  const lastActiveIdentityRef = useRef<string | null>(null);
  const lastActiveLabelRef = useRef<string | null>(null);
  const lastActiveRowIndexRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (!sideSession.sideOpen || !sideSession.activeIdentity) {
      openedIdentityRef.current = null;
      lastActiveIdentityRef.current = null;
      lastActiveLabelRef.current = null;
      lastActiveRowIndexRef.current = null;
      return;
    }
    if (openedIdentityRef.current === null) {
      openedIdentityRef.current = sideSession.activeIdentity;
    }
    lastActiveIdentityRef.current = sideSession.activeIdentity;
    lastActiveLabelRef.current = sideSession.activeCard?.label ?? null;
    lastActiveRowIndexRef.current = findActiveTitleButtonIndex(
      panelRef.current,
    );
  }, [
    displayRows,
    panelRef,
    sideSession.activeCard?.label,
    sideSession.activeIdentity,
    sideSession.sideOpen,
  ]);

  const handleRestoreScrollTop = useCallback(
    (scrollTop: number) => {
      const hostViewport = overviewViewport(panelRef.current);
      if (hostViewport && scrollTop > 0) {
        hostViewport.scrollTop = scrollTop;
      }
    },
    [panelRef],
  );

  const handleOverlayClose = useCallback(() => {
    const panel = panelRef.current;
    const openedIdentity = openedIdentityRef.current;
    const lastIdentity = lastActiveIdentityRef.current;
    if (!panel || !lastIdentity || lastIdentity === openedIdentity) {
      return;
    }
    const stillInList = displayRowsRef.current.some(
      (row) => getSessionIdentity(row.card) === lastIdentity,
    );
    if (!stillInList) {
      return;
    }
    const targetRow = findReturnTargetRow(
      panel,
      lastIdentity,
      lastActiveLabelRef.current,
      lastActiveRowIndexRef.current,
    );
    if (!targetRow || typeof targetRow.scrollIntoView !== 'function') {
      return;
    }
    const hostViewport = panel.parentElement;
    if (!isElementVisibleInViewport(targetRow, hostViewport)) {
      targetRow.scrollIntoView({ block: 'nearest' });
    }
  }, [panelRef]);

  return (
    <OverviewSplitShell
      preserveList={preserveList}
      sideOpen={sideSession.sideOpen}
      capturedScrollTop={sideSession.capturedScrollTop}
      onRestoreScrollTop={handleRestoreScrollTop}
      onOverlayClose={handleOverlayClose}
      onSideBySideChange={sideSession.setSideBySideActive}
      renderList={() => children}
      renderSidePane={
        host && sideSession.activeCard && sideSession.activeIdentity
          ? ({ overlay }) => (
              <OverviewSideSessionPane
                card={sideSession.activeCard!}
                identity={sideSession.activeIdentity!}
                sessionSummary={sessionByIdentity.get(
                  sideSession.activeIdentity!,
                )}
                cardsById={cardsById}
                registeredWorkspaces={registeredWorkspaces}
                scopeByWorkspace={scopeByWorkspace}
                overlay={overlay}
                host={host}
                navigation={navigation}
                canOpenInNewTab={sideSession.canOpenActiveInNewTab}
                onNavigate={sideSession.navigateToCard}
                onOpenFullScreen={onOpenFullScreen}
                onOpenInNewTab={(sessionId) => onOpenInNewTab([sessionId])}
                onClose={sideSession.closeSideSession}
              />
            )
          : undefined
      }
    />
  );
}
