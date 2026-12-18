/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Fragment,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleHelpIcon,
  LoaderCircleIcon,
  ShieldAlertIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  getSessionCatalogStore,
  peekSessionCatalogSummary,
} from '../../session-catalog/session-catalog-store';
import {
  SESSION_TREE_CHILD_STATUS_ORDER,
  countSessionTreeRoots,
  sliceSessionTreeRows,
  type SessionTreeChildStatus,
  type SessionTreeChildStatusCounts,
  type SessionTreeRenderOptions,
  type SessionTreeRow,
} from './sessionTree';
import type { SessionStackInfo } from './session-stack';
import { useSessionTree, type SessionTreeControllers } from './useSessionTree';
import {
  resolveSessionPrWorkspaceScope,
  type SessionPrWorkspaceScope,
} from './session-pr-refresh';

export type ParentWorkspaceScopeKind = SessionPrWorkspaceScope['kind'];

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

type ParentNavigationContext = {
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

const NAVIGABLE_KNOWN_SCOPE_KINDS: Record<
  Exclude<ParentWorkspaceScopeKind, 'unknown'>,
  boolean
> = {
  primary: true,
  locked: true,
  restricted: true,
  untrusted: false,
};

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

function formatChildStatusBreakdown(
  counts: SessionTreeChildStatusCounts | undefined,
  t: Translate,
): string | undefined {
  if (!counts) return undefined;
  const parts: string[] = [];
  for (const key of SESSION_TREE_CHILD_STATUS_ORDER) {
    const count = counts[key];
    if (!count) continue;
    const label = sessionTreeChildStatusLabel(key, t);
    if (label) parts.push(`${count} ${label}`);
  }
  return parts.length > 1 ? parts.join(' · ') : undefined;
}

function renderChildStatusIndicator(
  status: Exclude<SessionTreeChildStatus, null>,
  dotClassName: string,
) {
  switch (status) {
    case 'approval':
      return (
        <span
          className={dotClassName}
          data-web-shell-tree-status-icon="approval"
          aria-hidden="true"
        >
          <ShieldAlertIcon size={10} strokeWidth={2.2} aria-hidden="true" />
        </span>
      );
    case 'input':
      return (
        <span
          className={dotClassName}
          data-web-shell-tree-status-icon="question"
          aria-hidden="true"
        >
          <CircleHelpIcon size={10} strokeWidth={2.2} aria-hidden="true" />
        </span>
      );
    case 'error':
      return (
        <span
          className={dotClassName}
          data-web-shell-tree-status-icon="error"
          aria-hidden="true"
        >
          <AlertCircleIcon size={10} strokeWidth={2.2} aria-hidden="true" />
        </span>
      );
    case 'running':
      return (
        <span
          className={dotClassName}
          data-web-shell-tree-status-icon="running"
          aria-hidden="true"
        >
          <LoaderCircleIcon size={10} strokeWidth={2.2} aria-hidden="true" />
        </span>
      );
    case 'unread':
      return (
        <span
          className={dotClassName}
          data-web-shell-tree-status-icon="unread"
          aria-hidden="true"
        />
      );
  }
}

export interface SessionTreeToggleButtonProps {
  tree: SessionTreeRenderOptions | undefined;
  className: string;
  dotClassName: string;
}

/**
 * Inline parent-row toggle pill showing the derived-session count, an optional
 * collapsed child-status indicator, and the expand/collapse chevron. Keeping
 * the control after the title preserves left-edge alignment across all
 * top-level sessions.
 */
export function SessionTreeToggleButton({
  tree,
  className,
  dotClassName,
}: SessionTreeToggleButtonProps) {
  const { t } = useI18n();
  if (!tree || tree.childCount <= 0) return null;
  const collapsedStatus = !tree.expanded ? tree.childStatus : null;
  const breakdown = !tree.expanded
    ? formatChildStatusBreakdown(tree.childStatusCounts, t)
    : undefined;
  const statusText =
    breakdown ?? sessionTreeChildStatusLabel(collapsedStatus, t);
  const countLabel = t('sidebar.subSessions', { count: tree.childCount });
  const accessibleLabel = statusText
    ? `${countLabel} · ${statusText}`
    : countLabel;
  return (
    <button
      type="button"
      className={className}
      data-web-shell-session-tree-count=""
      data-child-status={collapsedStatus ?? undefined}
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
      {collapsedStatus
        ? renderChildStatusIndicator(collapsedStatus, dotClassName)
        : null}
      <span aria-hidden="true">{tree.childCount}</span>
      {tree.expanded ? (
        <ChevronDownIcon size={11} strokeWidth={2} aria-hidden="true" />
      ) : (
        <ChevronRightIcon
          size={11}
          strokeWidth={2}
          className="rtl:-scale-x-100"
          aria-hidden="true"
        />
      )}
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
export function resolveParentSessionInfo(options: {
  parentSessionId: string | undefined;
  workspaceCwd: string | undefined;
  client: DaemonClient | undefined;
  t: Translate;
  knownSessions?: readonly DaemonSessionSummary[];
}): ResolvedParentSession | undefined {
  const { parentSessionId, workspaceCwd, client, t, knownSessions } = options;
  if (!parentSessionId) return undefined;
  const fallbackLabel = t('sidebar.parentSession');
  const fromSameWorkspace = knownSessions?.find(
    (candidate) =>
      candidate.sessionId === parentSessionId &&
      (!workspaceCwd ||
        !candidate.workspaceCwd ||
        candidate.workspaceCwd === workspaceCwd),
  );
  const fromCache =
    fromSameWorkspace ??
    (client
      ? peekSessionCatalogSummary(client, parentSessionId, workspaceCwd)
      : undefined) ??
    knownSessions?.find((candidate) => candidate.sessionId === parentSessionId);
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

/**
 * Parent navigation must agree across the chat header and the details
 * surfaces: both resolve the parent's workspace with
 * `resolveSessionPrWorkspaceScope` and gate it here — only a known, trusted
 * workspace is navigable, and a locked sidebar may not link out to another
 * workspace. An `unknown` scope means the cwd is absent from the advertised
 * catalog, so it is only navigable when it is the workspace the session
 * already runs in (the catalog-less primary case).
 */
export function canOpenParentWorkspace(options: {
  kind: ParentWorkspaceScopeKind;
  targetCwd: string | undefined;
  lockedWorkspaceCwd: string | undefined;
  currentWorkspaceCwd: string | undefined;
}): boolean {
  const { kind, targetCwd, lockedWorkspaceCwd, currentWorkspaceCwd } = options;
  if (!targetCwd) return false;
  if (lockedWorkspaceCwd && targetCwd !== lockedWorkspaceCwd) return false;
  if (kind === 'unknown') return targetCwd === currentWorkspaceCwd;
  return NAVIGABLE_KNOWN_SCOPE_KINDS[kind];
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
  return useCallback(
    (s: DaemonSessionSummary, cwd: string | undefined, readOnly: boolean) =>
      buildParentSessionDetails({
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
        onOpenSession,
      }),
    [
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
  onOpen?: () => void;
}

export interface SessionStackDetails {
  position: number;
  size: number;
  /** Bottom → top, the same order the sidebar lists stacked siblings in. */
  entries: readonly SessionStackDetailsEntry[];
}

/**
 * A stack member's short label: its latest delivered PR number, else its name.
 * A `review` binding is a PR the session merely reviewed, so naming it here
 * would attribute somebody else's PR to this member — the same exclusion both
 * stack derivations apply.
 */
export function sessionStackEntryLabel(
  session: DaemonSessionSummary,
  untitledLabel: string,
): string {
  const prs = session.prs;
  for (let i = (prs?.length ?? 0) - 1; i >= 0; i -= 1) {
    const pr = prs![i]!;
    if (pr.source === 'review') continue;
    return `#${pr.number}`;
  }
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
  knownSessions: readonly DaemonSessionSummary[];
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
  const byId = new Map(
    options.knownSessions.map((candidate) => [candidate.sessionId, candidate]),
  );
  const entries = stack.stackChain.map((sessionId) => {
    const member = byId.get(sessionId);
    const current = sessionId === session.sessionId;
    const label = member
      ? sessionStackEntryLabel(member, options.untitledLabel)
      : sessionId.slice(0, 8);
    const targetCwd = member?.workspaceCwd || options.workspaceCwd;
    const openable =
      !options.readOnly &&
      !current &&
      Boolean(member) &&
      Boolean(targetCwd) &&
      options.canOpenWorkspace(targetCwd!);
    return {
      sessionId,
      label,
      current,
      ...(openable
        ? {
            onOpen: () =>
              options.onOpenSession(
                sessionId,
                targetCwd,
                member?.artifactCount,
              ),
          }
        : {}),
    };
  });
  return { position: stack.stackPosition, size: stack.stackSize, entries };
}

export function useSessionStackDetails(options: {
  knownSessions: readonly DaemonSessionSummary[];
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
    knownSessions,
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
        knownSessions,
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
    [
      knownSessions,
      lockedWorkspaceCwd,
      onOpenSession,
      resolveWorkspaceScope,
      untitledLabel,
    ],
  );
}

/**
 * Sidebar session-tree wiring: the expansion controller plus the per-workspace
 * active session id, so every list surface scopes auto-expansion and preview
 * bounds to the workspace that actually owns the open session.
 */
export function useSidebarSessionTree(options: {
  storageId: string;
  sessions: readonly DaemonSessionSummary[];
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
    isSessionUnread,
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
    (limit === undefined ? rows : sliceSessionTreeRows(rows, limit)).map(
      (row) => (
        <Fragment key={row.session.sessionId}>
          {renderRow(row, sessionTree.renderOptions(row), getExtra?.(row))}
        </Fragment>
      ),
    );
  return { rows, rootCount, renderNodes };
}
