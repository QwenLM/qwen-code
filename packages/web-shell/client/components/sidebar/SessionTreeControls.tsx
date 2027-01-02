/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonSessionPrInfo,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  TargetIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement } from '../../utils/dom';
import { findScrollContainer } from './use-sidebar-order-freeze';
import { RunningRingIcon } from '../ui/running-ring';
import styles from './WebShellSidebar.module.css';
import {
  getSessionCatalogStore,
  isSessionCatalogDeleted,
  markSessionCatalogDeleted,
  peekSessionCatalogSummary,
} from '../../session-catalog/session-catalog-store';
import {
  countSessionTreeRoots,
  findSessionTreeRootIndex,
  sliceSessionTreeRows,
  type SessionTreeChildStatus,
  type SessionTreeChildStatusCounts,
  type SessionTreeRenderOptions,
  type SessionTreeRow,
} from './sessionTree';
import {
  selectStackMemberDeliveryPr,
  type SessionStackInfo,
} from './session-stack';
import { useSessionTree, type SessionTreeControllers } from './useSessionTree';
import { resolveSessionPrWorkspaceScope } from './session-pr-refresh';
import {
  canOpenParentWorkspace,
  type ParentWorkspaceScopeKind,
} from './parent-workspace-gate';

export { canOpenParentWorkspace };
export type { ParentWorkspaceScopeKind };

/**
 * Workspace facts the chat header resolves parent navigation against. They are
 * the exact inputs the sidebar feeds its own scope resolver, so both surfaces
 * classify a parent workspace identically.
 */
export interface ParentNavigationWorkspaceSource {
  /** The advertised workspace catalog, including `kind: 'live'` entries. */
  workspaces: readonly DaemonWorkspaceCapability[] | undefined;
  workspaceCatalogAdvertised: boolean;
  primaryWorkspaceCwd: string | undefined;
  lockedWorkspaceCwd: string | undefined;
}

type ParentNavigationCapabilities =
  | {
      workspaces?: readonly DaemonWorkspaceCapability[];
      workspaceCwd?: string;
    }
  | null
  | undefined;

export type ParentNavigationContext = {
  capabilities?: ParentNavigationCapabilities;
  workspaceCwd?: string;
};

/**
 * Single derivation of the workspace facts parent navigation resolves against.
 * Returns primitive fields only: `useHeaderParentSession` memoizes on them, so
 * a helper returning a fresh object per render would recompute every render.
 */
export function resolveParentNavigationWorkspaceFacts(options: {
  workspaces: readonly DaemonWorkspaceCapability[] | undefined;
  workspace?: ParentNavigationContext;
  connection?: ParentNavigationContext;
  workspaceCapabilities?: ParentNavigationCapabilities;
  connectionCapabilities?: ParentNavigationCapabilities;
  connectionWorkspaceCwd?: string | undefined;
}): {
  workspaceCatalogAdvertised: boolean;
  primaryWorkspaceCwd: string | undefined;
} {
  const workspaces = options.workspaces ?? [];
  const workspaceCapabilities =
    options.workspaceCapabilities ?? options.workspace?.capabilities;
  const connectionCapabilities =
    options.connectionCapabilities ?? options.connection?.capabilities;
  return {
    workspaceCatalogAdvertised:
      workspaces.length > 0 ||
      workspaceCapabilities?.workspaces !== undefined ||
      connectionCapabilities?.workspaces !== undefined,
    primaryWorkspaceCwd:
      workspaces.find((entry) => entry.primary)?.cwd ??
      workspaceCapabilities?.workspaceCwd ??
      options.connectionWorkspaceCwd ??
      options.connection?.workspaceCwd ??
      connectionCapabilities?.workspaceCwd,
  };
}

type Translate = ReturnType<typeof useI18n>['t'];

export function sessionTreeChildStatusLabel(
  status: SessionTreeChildStatus,
  t: Translate,
): string | undefined {
  switch (status) {
    case 'approval':
      return t('sidebar.waitingForApproval');
    case 'input':
      return t('sidebar.userInputNeeded');
    case 'continuation':
      return t('sidebar.continuationNeeded');
    case 'error':
      return t('sidebar.subSessionStatusError');
    case 'running':
      return t('sidebar.running');
    case 'unread':
      return t('sidebar.completedUnread');
    default:
      return undefined;
  }
}

export interface SessionTreeToggleButtonProps {
  tree: SessionTreeRenderOptions | undefined;
  className: string;
  dotClassName: string;
}

type ToggleStatusSegmentKind = Exclude<SessionTreeChildStatus, null>;

interface ToggleStatusSegment {
  kind: ToggleStatusSegmentKind;
  count?: number;
  urgency: number;
  rank: number;
}

const TOGGLE_SEGMENT_URGENCY: Record<ToggleStatusSegmentKind, number> = {
  approval: 0,
  input: 1,
  continuation: 2,
  error: 3,
  running: 4,
  unread: 5,
};

function validToggleChildCounts(
  tree: SessionTreeRenderOptions,
): SessionTreeChildStatusCounts | undefined {
  const counts = tree.childStatusCounts;
  return counts && counts.total === tree.childCount ? counts : undefined;
}

function buildToggleSegments(
  tree: SessionTreeRenderOptions,
): ToggleStatusSegment[] {
  const counts = validToggleChildCounts(tree);
  const raw: Array<Omit<ToggleStatusSegment, 'rank'>> = [];

  if (counts) {
    if (counts.running > 0) {
      raw.push({
        kind: 'running',
        count: counts.running,
        urgency: TOGGLE_SEGMENT_URGENCY.running,
      });
    }
    const attention = counts.approval + counts.input;
    if (attention > 0) {
      const attentionKind = counts.approval > 0 ? 'approval' : 'input';
      raw.push({
        kind: attentionKind,
        count: attention,
        urgency: TOGGLE_SEGMENT_URGENCY[attentionKind],
      });
    }
    if (counts.error > 0) {
      raw.push({
        kind: 'error',
        count: counts.error,
        urgency: TOGGLE_SEGMENT_URGENCY.error,
      });
    }
    if (counts.continuation > 0) {
      raw.push({
        kind: 'continuation',
        count: counts.continuation,
        urgency: TOGGLE_SEGMENT_URGENCY.continuation,
      });
    }
    if (raw.length === 0 && counts.unread > 0) {
      raw.push({
        kind: 'unread',
        count: counts.unread,
        urgency: TOGGLE_SEGMENT_URGENCY.unread,
      });
    }
  } else if (tree.childStatus) {
    raw.push({
      kind: tree.childStatus,
      count:
        tree.childCount > 1 && tree.childStatusCount
          ? tree.childStatusCount
          : undefined,
      urgency: TOGGLE_SEGMENT_URGENCY[tree.childStatus],
    });
  }

  const rankByKind = new Map<ToggleStatusSegmentKind, number>();
  [...raw]
    .sort((a, b) => a.urgency - b.urgency)
    .forEach((segment, index) => {
      rankByKind.set(segment.kind, index + 1);
    });

  return raw.map((segment) => ({
    ...segment,
    rank: rankByKind.get(segment.kind) ?? 1,
  }));
}

function buildToggleAccessibleLabel(
  tree: SessionTreeRenderOptions,
  counts: SessionTreeChildStatusCounts | undefined,
  t: Translate,
): string {
  const countLabel = t('sidebar.subSessions', { count: tree.childCount });
  if (counts) {
    const entries: Array<{ label: string; count: number }> = [];
    const ordered: ReadonlyArray<
      readonly [Exclude<SessionTreeChildStatus, null>, number]
    > = [
      ['running', counts.running],
      ['approval', counts.approval],
      ['input', counts.input],
      ['continuation', counts.continuation],
      ['error', counts.error],
      ['unread', counts.unread],
    ];
    for (const [status, count] of ordered) {
      if (count <= 0) continue;
      const label = sessionTreeChildStatusLabel(status, t);
      if (label) entries.push({ label, count });
    }
    if (entries.length === 0) {
      return tree.completedChildGoals !== undefined
        ? `${countLabel} · ${t('sidebar.goals')} · ${t('goal.status.complete')}: ${tree.completedChildGoals}`
        : countLabel;
    }
    if (
      tree.childCount === 1 &&
      entries.length === 1 &&
      entries[0]!.count === 1
    ) {
      return `${countLabel} · ${entries[0]!.label}`;
    }
    return `${countLabel} · ${entries
      .map((entry) => `${entry.label}: ${entry.count}`)
      .join(' · ')}`;
  }
  const statusText = sessionTreeChildStatusLabel(tree.childStatus, t);
  const statusCount =
    tree.childStatus && tree.childCount > 1 ? tree.childStatusCount : undefined;
  return statusText
    ? `${countLabel} · ${statusText}${statusCount ? `: ${statusCount}` : ''}`
    : tree.completedChildGoals !== undefined
      ? `${countLabel} · ${t('sidebar.goals')} · ${t('goal.status.complete')}: ${tree.completedChildGoals}`
      : countLabel;
}

function renderToggleSegmentIndicator(
  kind: ToggleStatusSegmentKind,
  dotClassName: string,
  t: Translate,
) {
  if (kind === 'continuation') {
    return <span>{t('sidebar.continuationNeededShort')}</span>;
  }
  return (
    <span className={dotClassName}>
      {kind === 'running' ? (
        <RunningRingIcon />
      ) : kind === 'error' ? (
        <TriangleAlertIcon aria-hidden="true" />
      ) : null}
    </span>
  );
}

/**
 * The chevron and count share one keyboard stop even when the chevron
 * occupies the leading gutter in compact rows.
 */
export function SessionTreeToggleButton({
  tree,
  className,
  dotClassName,
}: SessionTreeToggleButtonProps) {
  const { t } = useI18n();
  if (!tree || tree.childCount <= 0) return null;
  const validCounts = validToggleChildCounts(tree);
  const segments = buildToggleSegments(tree);
  const primarySegment = segments.find((segment) => segment.rank === 1);
  const rollupStatus = validCounts
    ? (primarySegment?.kind ?? null)
    : tree.childStatus;
  const completed = !rollupStatus ? tree.completedChildGoals : undefined;
  const accessibleLabel = buildToggleAccessibleLabel(tree, validCounts, t);
  const showMultiChildCounts =
    tree.childCount > 1 && segments.some((segment) => segment.count != null);
  const singleIndicatorSegment =
    !showMultiChildCounts && segments.length > 0
      ? (primarySegment ?? segments[0])
      : undefined;

  return (
    <button
      type="button"
      className={className}
      data-web-shell-session-tree-count=""
      data-child-status={rollupStatus ?? undefined}
      data-child-status-multi={
        showMultiChildCounts && segments.length > 1 ? 'true' : undefined
      }
      aria-expanded={tree.expanded}
      aria-label={accessibleLabel}
      title={accessibleLabel}
      onClick={(event) => {
        event.stopPropagation();
        tree.onToggle();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      // Enter/Space on this button must not reach the row's own keydown, which
      // opens the session: one keypress would both toggle the tree and
      // navigate away.
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.stopPropagation();
        }
      }}
    >
      {singleIndicatorSegment && (
        <>
          <span
            className={styles.sessionTreeStatusSegment}
            data-child-status-segment={singleIndicatorSegment.kind}
            data-child-status-rank={singleIndicatorSegment.rank}
            aria-hidden="true"
          >
            {renderToggleSegmentIndicator(
              singleIndicatorSegment.kind,
              dotClassName,
              t,
            )}
          </span>
          {singleIndicatorSegment.kind === 'continuation' ? ' ' : null}
        </>
      )}
      {!rollupStatus && completed !== undefined && (
        <TargetIcon size={12} aria-hidden="true" />
      )}
      {showMultiChildCounts && (
        <>
          {segments.map((segment, index) => (
            <Fragment key={segment.kind}>
              {index > 0 ? ' ' : null}
              <span
                className={styles.sessionTreeStatusSegment}
                data-child-status-segment={segment.kind}
                data-child-status-rank={segment.rank}
                data-child-status-count={segment.count}
                aria-hidden="true"
                dir={segment.kind === 'continuation' ? undefined : 'ltr'}
              >
                {renderToggleSegmentIndicator(segment.kind, dotClassName, t)}
                {segment.kind === 'continuation' ? ' ' : null}
                <span dir="ltr">{segment.count}</span>
              </span>
            </Fragment>
          ))}
          <span
            className={styles.sessionTreeStatusDivider}
            data-web-shell-session-tree-divider=""
            aria-hidden="true"
          />{' '}
        </>
      )}
      <span
        className={styles.sessionTreeTotalCount}
        data-child-total={tree.childCount}
        aria-hidden="true"
        dir="ltr"
      >
        {completed !== undefined ? `${completed}/` : ''}
        {tree.childCount}
      </span>
      <span className={styles.sessionTreeChevron} aria-hidden="true">
        {tree.expanded ? (
          <ChevronDownIcon size={11} />
        ) : (
          <ChevronRightIcon size={11} className="rtl:-scale-x-100" />
        )}
      </span>
    </button>
  );
}

function measureDisclosureInScroller(
  element: HTMLElement,
  scroller: HTMLElement,
  stickyHeight: number,
): { visible: boolean; contentTop: number } | null {
  const elementRect = element.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  if (elementRect.height <= 0 || scrollerRect.height <= 0) return null;
  return {
    visible:
      elementRect.top >= scrollerRect.top + stickyHeight &&
      elementRect.top < scrollerRect.bottom,
    contentTop: elementRect.top - scrollerRect.top + scroller.scrollTop,
  };
}

function SessionChildDisclosure({
  disclosure,
  onToggle,
  onUnmount,
  onFocus,
  onBlur,
}: {
  disclosure: NonNullable<SessionTreeRow['disclosure']>;
  onToggle: (parentId: string) => void;
  onUnmount: (parentId: string) => void;
  onFocus: (parentId: string, element: HTMLElement) => void;
  onBlur: () => void;
}) {
  const { t } = useI18n();
  const { hidden, parentId, status, count } = disclosure;
  const buttonRef = useRef<HTMLButtonElement>(null);
  const toggleRequestedRef = useRef(false);
  const scrollStateRef = useRef<{
    top: number;
    visible: boolean | null;
    contentTop: number | null;
  } | null>(null);
  useLayoutEffect(() => () => onUnmount(parentId), [onUnmount, parentId]);
  useLayoutEffect(() => {
    const button = buttonRef.current;
    const toggled = toggleRequestedRef.current;
    toggleRequestedRef.current = false;
    if (!button) return;
    if (getShadowAwareActiveElement(button) !== button) {
      scrollStateRef.current = null;
      return;
    }
    const scroller = findScrollContainer(button);
    // The primary list is a sibling of its workspace section. Other lists
    // live inside their section, including Live and remote workspaces.
    const stickyHeight =
      button
        .closest('[data-sidebar-workspace], [data-web-shell-workspace-section]')
        ?.querySelector('[data-web-shell-workspace-header-sticky]')
        ?.getBoundingClientRect().height ?? 0;
    const measured = scroller
      ? measureDisclosureInScroller(button, scroller, stickyHeight)
      : null;
    const top = scroller?.scrollTop ?? 0;
    const visible = measured ? measured.visible : null;
    const contentTop = measured ? measured.contentTop : null;
    const previous = scrollStateRef.current;
    const scrollDelta = previous ? top - previous.top : 0;
    const contentDelta =
      previous?.contentTop != null && contentTop != null
        ? contentTop - previous.contentTop
        : null;
    const layoutPush =
      previous?.visible === true &&
      visible === false &&
      (previous.top === top ||
        (contentDelta !== null &&
          contentDelta !== 0 &&
          Math.sign(contentDelta) === Math.sign(scrollDelta) &&
          Math.abs(contentDelta) > Math.abs(scrollDelta)));
    scrollStateRef.current = { top, visible, contentTop };
    if (!toggled && !layoutPush) return;
    // Leave room for the 2px focus outline and its 2px offset.
    button.style.scrollMarginBlockStart = stickyHeight
      ? `${stickyHeight + 4}px`
      : '';
    button.scrollIntoView?.({ block: 'nearest' });
    if (scroller) {
      const after = measureDisclosureInScroller(button, scroller, stickyHeight);
      scrollStateRef.current = {
        top: scroller.scrollTop,
        visible: after ? after.visible : null,
        contentTop: after ? after.contentTop : null,
      };
    }
  });
  return (
    <button
      ref={buttonRef}
      type="button"
      className={styles.showAllSessions}
      data-web-shell-child-preview=""
      aria-expanded={!hidden}
      onFocus={(event) => onFocus(parentId, event.currentTarget)}
      onBlur={onBlur}
      onClick={() => {
        toggleRequestedRef.current = true;
        onToggle(parentId);
      }}
    >
      {hidden
        ? t('sidebar.showMoreSessions', { count: hidden })
        : t('sidebar.collapse')}
      {status && ` · ${sessionTreeChildStatusLabel(status, t)}: ${count}`}
    </button>
  );
}

export interface ResolvedParentSession {
  sessionId: string;
  workspaceCwd?: string;
  label: string;
  /** True when a real parent display name was resolved; false for the generic fallback. */
  hasResolvedName: boolean;
  /** True when an actual parent record, not just the child's cwd, supplied the workspace. */
  hasWorkspaceOwner: boolean;
  artifactCount?: number;
}

/**
 * Resolves a child session's parent display name and owning workspace from
 * already-loaded session lists or the shared catalog cache without issuing a
 * network request.
 */
export function isPermanentlyMissingSessionError(error: unknown): boolean {
  if (error instanceof DaemonHttpError && error.status === 404) {
    const body =
      error.body && typeof error.body === 'object'
        ? (error.body as Record<string, unknown>)
        : undefined;
    return body?.['code'] === 'session_not_found';
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    if (record['code'] === 'session_not_found') return true;
    const body =
      record['body'] && typeof record['body'] === 'object'
        ? (record['body'] as Record<string, unknown>)
        : undefined;
    if (record['status'] === 404 && body?.['code'] === 'session_not_found') {
      return true;
    }
  }
  return false;
}

export function resolveParentSessionInfo(options: {
  parentSessionId: string | undefined;
  workspaceCwd: string | undefined;
  client: DaemonClient | undefined;
  t: Translate;
  knownSessions?: readonly DaemonSessionSummary[];
}): ResolvedParentSession | undefined {
  const { parentSessionId, workspaceCwd, client, t, knownSessions } = options;
  if (!parentSessionId) return undefined;
  const isDeleted = (candidateCwd: string | undefined): boolean =>
    Boolean(
      client && isSessionCatalogDeleted(client, parentSessionId, candidateCwd),
    );
  const fallbackLabel = t('sidebar.parentSession');
  const fromSameWorkspace = knownSessions?.find(
    (candidate) =>
      candidate.sessionId === parentSessionId &&
      (!workspaceCwd ||
        !candidate.workspaceCwd ||
        candidate.workspaceCwd === workspaceCwd) &&
      !isDeleted(candidate.workspaceCwd ?? workspaceCwd),
  );
  const fromCache =
    fromSameWorkspace ??
    (client
      ? peekSessionCatalogSummary(client, parentSessionId, workspaceCwd)
      : undefined) ??
    knownSessions?.find(
      (candidate) =>
        candidate.sessionId === parentSessionId &&
        !isDeleted(candidate.workspaceCwd ?? workspaceCwd),
    );
  if (!fromCache && isDeleted(workspaceCwd)) return undefined;
  const resolvedName = fromCache?.displayName?.trim();
  return {
    sessionId: parentSessionId,
    workspaceCwd: fromCache?.workspaceCwd || workspaceCwd,
    label: resolvedName || fallbackLabel,
    hasResolvedName: Boolean(resolvedName),
    hasWorkspaceOwner: Boolean(fromCache),
    artifactCount: fromCache?.artifactCount,
  };
}

export function buildParentSessionDetails(options: {
  session: DaemonSessionSummary;
  workspaceCwd: string | undefined;
  client: DaemonClient | undefined;
  t: Translate;
  knownSessions?: readonly DaemonSessionSummary[];
  readOnly: boolean;
  canOpenWorkspace: (
    workspaceCwd: string,
    hasWorkspaceOwner?: boolean,
  ) => boolean;
  onOpenSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}):
  | { label: string; hasResolvedName: boolean; onOpen?: () => void }
  | undefined {
  const parentInfo = resolveParentSessionInfo({
    parentSessionId: options.session.parentSessionId,
    workspaceCwd: options.workspaceCwd,
    client: options.client,
    t: options.t,
    knownSessions: options.knownSessions,
  });
  if (!parentInfo) return undefined;
  const openable =
    !options.readOnly &&
    Boolean(parentInfo.workspaceCwd) &&
    options.canOpenWorkspace(
      parentInfo.workspaceCwd!,
      parentInfo.hasWorkspaceOwner,
    );
  return {
    label: parentInfo.label,
    hasResolvedName: parentInfo.hasResolvedName,
    onOpen: openable
      ? () =>
          options.onOpenSession(
            parentInfo.sessionId,
            parentInfo.workspaceCwd,
            parentInfo.artifactCount,
          )
      : undefined,
  };
}

export function resolveHeaderParentSession(
  options: {
    enabled: boolean;
    sessionId: string | undefined;
    sessionContextKind: string | undefined;
    currentSessionSummary: DaemonSessionSummary | undefined;
    workspaceCwd: string | undefined;
    client: DaemonClient | undefined;
    t: Translate;
    onOpen: (
      sessionId: string,
      workspaceCwd: string | undefined,
      artifactCount?: number,
    ) => void;
  } & ParentNavigationWorkspaceSource,
):
  | { label: string; hasResolvedName: boolean; onOpen?: () => void }
  | undefined {
  if (
    !options.enabled ||
    !options.sessionId ||
    options.sessionContextKind === 'standalone' ||
    options.sessionContextKind === 'live'
  ) {
    return undefined;
  }
  // Guard against stale summary from the previous session before layout reset.
  const matchingSummary =
    options.currentSessionSummary?.sessionId === options.sessionId
      ? options.currentSessionSummary
      : undefined;
  const cachedCurrent = options.client
    ? peekSessionCatalogSummary(
        options.client,
        options.sessionId,
        options.workspaceCwd,
      )
    : undefined;
  const parentSessionId =
    matchingSummary?.parentSessionId ?? cachedCurrent?.parentSessionId;
  // Match the details' normalization before an uncached parent inherits cwd.
  const currentWorkspaceCwd = resolveSessionPrWorkspaceScope({
    sessionWorkspaceCwd: matchingSummary?.workspaceCwd ?? options.workspaceCwd,
    workspaces: options.workspaces,
    workspaceCatalogAdvertised: options.workspaceCatalogAdvertised,
    primaryWorkspaceCwd: options.primaryWorkspaceCwd,
    lockedWorkspaceCwd: options.lockedWorkspaceCwd,
    allowImplicitPrimaryFallback: true,
  }).cwd;
  const parentInfo = resolveParentSessionInfo({
    parentSessionId,
    workspaceCwd: currentWorkspaceCwd,
    client: options.client,
    t: options.t,
  });
  if (!parentInfo) return undefined;
  // Same resolver, workspace source, and predicate as the sidebar details
  // surfaces, so lock, trust, and unadvertised-cwd policy cannot diverge. A
  // refused parent keeps its read-only label so lineage stays visible.
  const parentWorkspaceScope = resolveSessionPrWorkspaceScope({
    sessionWorkspaceCwd: parentInfo.workspaceCwd,
    workspaces: options.workspaces,
    workspaceCatalogAdvertised: options.workspaceCatalogAdvertised,
    primaryWorkspaceCwd: options.primaryWorkspaceCwd,
    lockedWorkspaceCwd: options.lockedWorkspaceCwd,
    allowImplicitPrimaryFallback: true,
  });
  const openable =
    (parentInfo.hasWorkspaceOwner ||
      !options.client ||
      parentWorkspaceScope.kind === 'primary' ||
      parentWorkspaceScope.kind === 'locked' ||
      parentWorkspaceScope.kind === 'unknown') &&
    canOpenParentWorkspace({
      kind: parentWorkspaceScope.kind,
      targetCwd: parentInfo.workspaceCwd,
      lockedWorkspaceCwd: options.lockedWorkspaceCwd,
      currentWorkspaceCwd,
    });
  if (!openable) {
    return {
      label: parentInfo.label,
      hasResolvedName: parentInfo.hasResolvedName,
      onOpen: undefined,
    };
  }
  return {
    label: parentInfo.label,
    hasResolvedName: parentInfo.hasResolvedName,
    onOpen: () =>
      options.onOpen(
        parentInfo.sessionId,
        parentInfo.workspaceCwd,
        parentInfo.artifactCount,
      ),
  };
}

export function useParentSessionDetails(options: {
  client: DaemonClient | undefined;
  knownSessions: readonly DaemonSessionSummary[];
  resolveWorkspaceScope: (session: DaemonSessionSummary) => {
    kind: ParentWorkspaceScopeKind;
  };
  lockedWorkspaceCwd: string | undefined;
  onOpenSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}) {
  const { t } = useI18n();
  const {
    client,
    knownSessions,
    resolveWorkspaceScope,
    lockedWorkspaceCwd,
    onOpenSession,
  } = options;
  const catalog = client ? getSessionCatalogStore(client) : undefined;
  const catalogRevision = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        catalog ? catalog.subscribeCatalog(listener) : () => undefined,
      [catalog],
    ),
    () => (catalog ? catalog.getCatalogRevision() : 0),
    () => 0,
  );
  return useCallback(
    (s: DaemonSessionSummary, cwd: string | undefined, readOnly: boolean) => {
      void catalogRevision;
      return buildParentSessionDetails({
        session: s,
        workspaceCwd: cwd,
        client,
        t,
        knownSessions,
        readOnly,
        canOpenWorkspace: (targetCwd, hasWorkspaceOwner) => {
          const scope = resolveWorkspaceScope({
            ...s,
            workspaceCwd: targetCwd,
          });
          return (
            (hasWorkspaceOwner !== false ||
              !client ||
              scope.kind === 'primary' ||
              scope.kind === 'locked' ||
              scope.kind === 'unknown') &&
            canOpenParentWorkspace({
              kind: scope.kind,
              targetCwd,
              lockedWorkspaceCwd,
              currentWorkspaceCwd: cwd,
            })
          );
        },
        onOpenSession: (targetId, targetCwd, artifactCount) => {
          try {
            const result = onOpenSession(
              targetId,
              targetCwd,
              artifactCount,
            ) as unknown;
            if (
              result &&
              typeof (result as PromiseLike<unknown>).then === 'function'
            ) {
              void Promise.resolve(result).catch((error: unknown) => {
                if (client && isPermanentlyMissingSessionError(error)) {
                  markSessionCatalogDeleted(client, [targetId], targetCwd);
                }
              });
            }
          } catch (error) {
            if (client && isPermanentlyMissingSessionError(error)) {
              markSessionCatalogDeleted(client, [targetId], targetCwd);
            }
          }
        },
      });
    },
    [
      catalogRevision,
      client,
      knownSessions,
      lockedWorkspaceCwd,
      onOpenSession,
      resolveWorkspaceScope,
      t,
    ],
  );
}

export interface SessionStackDetailsEntry {
  sessionId: string;
  label: string;
  current: boolean;
  pr?: DaemonSessionPrInfo;
  onOpen?: () => void;
}

export interface SessionStackDetails {
  position: number;
  size: number;
  /** Bottom → top, the same order the sidebar lists stacked siblings in. */
  entries: readonly SessionStackDetailsEntry[];
}

/**
 * A stack member's short label: its selected delivery PR number, else its name.
 * Review and verification bindings belong to somebody else's PR, so naming them
 * here would misattribute that work to this member.
 */
export function sessionStackEntryLabel(
  session: DaemonSessionSummary,
  untitledLabel: string,
  pr = selectStackMemberDeliveryPr(session.prs),
): string {
  if (pr) return `#${pr.number}`;
  return (
    session.displayName?.trim() ||
    untitledLabel ||
    session.sessionId.slice(0, 8)
  );
}

/**
 * The full stack chain for the details surfaces, with the same workspace
 * navigation gate the parent breadcrumb uses: a member in an untrusted or
 * locked-away workspace keeps its label but offers no jump.
 */
export function buildSessionStackDetails(options: {
  stack: SessionStackInfo | undefined;
  session: DaemonSessionSummary;
  workspaceCwd: string | undefined;
  untitledLabel: string;
  readOnly: boolean;
  canOpenWorkspace: (workspaceCwd: string) => boolean;
  onOpenSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}): SessionStackDetails | undefined {
  const { stack, session } = options;
  if (!stack || stack.stackSize < 2) return undefined;
  const entries = stack.stackMembers.map((member) => {
    const { sessionId } = member;
    const current = sessionId === session.sessionId;
    const pr = selectStackMemberDeliveryPr(member.prs);
    const label = sessionStackEntryLabel(member, options.untitledLabel, pr);
    const targetCwd = member.workspaceCwd || options.workspaceCwd;
    const openable =
      !options.readOnly &&
      !current &&
      targetCwd &&
      options.canOpenWorkspace(targetCwd);
    return {
      sessionId,
      label,
      current,
      ...(pr ? { pr } : {}),
      ...(openable
        ? {
            onOpen: () =>
              options.onOpenSession(sessionId, targetCwd, member.artifactCount),
          }
        : {}),
    };
  });
  return { position: stack.stackPosition, size: stack.stackSize, entries };
}

export function useSessionStackDetails(options: {
  untitledLabel: string;
  resolveWorkspaceScope: (session: DaemonSessionSummary) => {
    kind: ParentWorkspaceScopeKind;
  };
  lockedWorkspaceCwd: string | undefined;
  onOpenSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
}) {
  const {
    untitledLabel,
    resolveWorkspaceScope,
    lockedWorkspaceCwd,
    onOpenSession,
  } = options;
  return useCallback(
    (
      session: DaemonSessionSummary,
      stack: SessionStackInfo | undefined,
      cwd: string | undefined,
      readOnly: boolean,
    ) =>
      buildSessionStackDetails({
        stack,
        session,
        workspaceCwd: cwd,
        untitledLabel,
        readOnly,
        canOpenWorkspace: (targetCwd) =>
          canOpenParentWorkspace({
            kind: resolveWorkspaceScope({ ...session, workspaceCwd: targetCwd })
              .kind,
            targetCwd,
            lockedWorkspaceCwd,
            currentWorkspaceCwd: cwd,
          }),
        onOpenSession,
      }),
    [lockedWorkspaceCwd, onOpenSession, resolveWorkspaceScope, untitledLabel],
  );
}

/**
 * Sidebar session-tree wiring: the expansion controller plus the per-workspace
 * active session id, so every list surface scopes auto-expansion and preview
 * bounds to the workspace that actually owns the open session.
 */
export function useSidebarSessionTree(options: {
  storageId: string;
  editingSessionId?: string;
  isTouchActions?: boolean;
  sessions: readonly DaemonSessionSummary[];
  stackPageSessions?: readonly DaemonSessionSummary[];
  connection: { sessionId?: string; workspaceCwd?: string };
  primaryWorkspaceCwd: string | undefined;
  isSessionUnread: (session: DaemonSessionSummary) => boolean;
}) {
  const {
    storageId,
    sessions,
    connection,
    primaryWorkspaceCwd,
    isSessionUnread,
  } = options;
  const primaryActiveSessionId = resolveWorkspaceActiveSessionId(
    connection,
    primaryWorkspaceCwd,
    true,
  );
  const tree = useSessionTree(storageId, sessions, false, {
    activeSessionId: primaryActiveSessionId,
    editingSessionId: options.editingSessionId,
    isTouchActions: options.isTouchActions,
    isSessionUnread,
    stackPageSessions: options.stackPageSessions,
  });
  const activeSessionIdFor = useCallback(
    (cwd: string | undefined) =>
      resolveWorkspaceActiveSessionId(connection, cwd),
    [connection],
  );
  return { tree, primaryActiveSessionId, activeSessionIdFor };
}

/**
 * Chat-header parent breadcrumb, resolved from already-cached catalog pages.
 * The precomputed-facts signature is preserved for legacy callers without the
 * full workspace context; supplying that context derives the same primitive
 * facts through the shared helper instead.
 */
export function useHeaderParentSession(
  options: {
    enabled: boolean;
    workspace?: ParentNavigationContext;
    connection: {
      sessionId?: string;
      workspaceCwd?: string;
      sessionContext?: { kind?: string } | null;
      capabilities?: ParentNavigationCapabilities;
    };
    currentSessionSummary: DaemonSessionSummary | undefined;
    client: DaemonClient | undefined;
    onOpen: (
      sessionId: string,
      workspaceCwd: string | undefined,
      artifactCount?: number,
    ) => Promise<unknown> | void;
    onError?: (error: unknown) => void;
  } & (
    | (ParentNavigationWorkspaceSource & {
        workspace?: undefined;
      })
    | (Pick<
        ParentNavigationWorkspaceSource,
        'workspaces' | 'lockedWorkspaceCwd'
      > & {
        workspace: ParentNavigationContext;
      })
  ),
) {
  const { t } = useI18n();
  const {
    enabled,
    connection,
    currentSessionSummary,
    client,
    workspaces,
    lockedWorkspaceCwd,
    onOpen,
    onError,
  } = options;
  const { workspaceCatalogAdvertised, primaryWorkspaceCwd } = options.workspace
    ? resolveParentNavigationWorkspaceFacts(options)
    : options;
  // Callers pass inline closures. Keeping them out of the memo deps avoids
  // re-walking every cached catalog page on each parent render (streaming
  // re-renders the app many times per second).
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const catalog = useMemo(
    () => (client ? getSessionCatalogStore(client) : undefined),
    [client],
  );
  const subscribeCatalog = useCallback(
    (listener: () => void) => {
      if (!enabled || !catalog) return () => undefined;
      return catalog.subscribeCatalog(listener);
    },
    [catalog, enabled],
  );
  const getCatalogRevision = useCallback(
    () => catalog?.getCatalogRevision() ?? 0,
    [catalog],
  );
  const catalogRevision = useSyncExternalStore(
    subscribeCatalog,
    getCatalogRevision,
    () => 0,
  );
  // This lookup depends on opaque committed catalog state. The counter is an
  // intentional invalidation input, not a redundant dependency.
  /* eslint-disable react-hooks/exhaustive-deps */
  return useMemo(() => {
    return resolveHeaderParentSession({
      enabled,
      sessionId: connection.sessionId,
      sessionContextKind: connection.sessionContext?.kind,
      currentSessionSummary,
      workspaceCwd: connection.workspaceCwd,
      client,
      workspaces,
      workspaceCatalogAdvertised,
      primaryWorkspaceCwd,
      lockedWorkspaceCwd,
      t,
      onOpen: (sessionId, workspaceCwd, artifactCount) => {
        void Promise.resolve()
          .then(() => onOpenRef.current(sessionId, workspaceCwd, artifactCount))
          .catch((error: unknown) => {
            if (client && isPermanentlyMissingSessionError(error)) {
              markSessionCatalogDeleted(client, [sessionId], workspaceCwd);
            }
            onErrorRef.current?.(error);
          });
      },
    });
  }, [
    catalogRevision,
    client,
    connection.sessionContext?.kind,
    connection.sessionId,
    connection.workspaceCwd,
    currentSessionSummary,
    enabled,
    lockedWorkspaceCwd,
    primaryWorkspaceCwd,
    t,
    workspaces,
    workspaceCatalogAdvertised,
  ]);
  /* eslint-enable react-hooks/exhaustive-deps */
}

export function resolveWorkspaceActiveSessionId(
  connection: { sessionId?: string; workspaceCwd?: string },
  cwd: string | undefined,
  allowUnscoped = false,
): string | undefined {
  return (cwd && cwd === connection.workspaceCwd) ||
    (allowUnscoped && !connection.workspaceCwd)
    ? connection.sessionId
    : undefined;
}

export function buildSessionTreeSection<Extra = undefined>(
  sessionTree: SessionTreeControllers,
  sessions: readonly DaemonSessionSummary[],
  renderRow: (
    row: SessionTreeRow,
    tree: SessionTreeRenderOptions,
    extra?: Extra,
  ) => ReactNode,
) {
  const rows = sessionTree.buildRows(sessions);
  const rootCount = countSessionTreeRoots(rows);
  const renderNodes = (
    limit?: number,
    getExtra?: (row: SessionTreeRow) => Extra,
  ) =>
    renderSessionTreeRows(
      sessionTree,
      limit === undefined ? rows : sliceSessionTreeRows(rows, limit),
      (row, tree) => renderRow(row, tree, getExtra?.(row)),
    );
  const focusedRootIndex = [
    sessionTree.focusedChildSessionId,
    sessionTree.focusedDisclosureParentId,
    sessionTree.menuAnchorSessionId,
  ].reduce(
    (maxIndex, sessionId) =>
      sessionId
        ? Math.max(
            maxIndex,
            findSessionTreeRootIndex(
              rows,
              (session) => session.sessionId === sessionId,
            ),
          )
        : maxIndex,
    -1,
  );
  return { rows, rootCount, focusedRootIndex, renderNodes };
}

export function renderSessionTreeRows(
  sessionTree: SessionTreeControllers,
  rows: readonly SessionTreeRow[],
  renderRow: (row: SessionTreeRow, tree: SessionTreeRenderOptions) => ReactNode,
) {
  const nodes: ReactNode[] = [];
  for (const row of rows) {
    nodes.push(
      <Fragment key={row.session.sessionId}>
        {renderRow(row, sessionTree.renderOptions(row))}
      </Fragment>,
    );
    // Keep focus on the same button when the last visible sibling changes.
    if (row.disclosure)
      nodes.push(
        <SessionChildDisclosure
          key={`more:${row.disclosure.parentId}`}
          disclosure={row.disclosure}
          onToggle={sessionTree.toggleAll}
          onUnmount={sessionTree.clearShowAll}
          onFocus={sessionTree.focusDisclosure}
          onBlur={sessionTree.blurDisclosure}
        />,
      );
  }
  return nodes;
}
