/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import { ArrowLeftIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import {
  type ColumnDef,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import {
  useConnection,
  useWorkspace,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { workspaceLabel } from '../../utils/workspace';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import {
  SESSION_LIST_PAGE_SIZE,
  WEB_SHELL_SESSION_SOURCE_TYPE,
} from '../../constants/sessions';
import {
  useSessionCatalogController,
  useSessionCatalogQuery,
} from '../../session-catalog/session-catalog-hooks';
import { resolveSessionCatalogRouteKind } from '../../session-catalog/session-catalog-store';
import {
  hasComputedTreeSummary,
  retainComputedTreeSummary,
  seedWorkspaceGitStatus,
} from '../GitBranchIndicator';
import { useWorkspaceOverview } from '../sidebar/useWorkspaceOverview';
import { summarizeSessions } from '../sidebar/workspaceOverviewModel';
import {
  resolveWorkspaceRemovalDisabledReason,
  useWorkspaceRemoval,
} from './useWorkspaceRemoval';
import { useWorkspaceTrustGrant } from './use-workspace-trust-grant';
import { WorkspaceRemovalDialog } from './WorkspaceRemovalDialog';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { DataTable, type DataTableColumnMeta } from '../ui/data-table';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { TooltipProvider } from '../ui/tooltip';
import styles from './WorkspacesOverviewPanel.module.css';

/**
 * Counts change on the order of prompts, not keystrokes. The query is
 * byte-identical to useOtherWorkspaceSessions', so for secondary workspaces
 * the catalog store dedupes the panel with the sidebar's own subscription;
 * an expanded row's qualified 10s query is a separate entry.
 */
const SESSIONS_POLL_MS = 30_000;
const GIT_POLL_MS = 60_000;

/** One page of the active default catalog, including Qwen Live tasks. */
function useWorkspaceSessionsPage(cwd: string, enabled: boolean) {
  const workspace = useWorkspace();
  const routeKind = resolveSessionCatalogRouteKind(
    workspace.client,
    workspace.capabilities,
    cwd,
  );
  const query = useMemo(
    () => ({
      routeKind,
      workspaceCwd: cwd,
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active' as const,
        sourceType: WEB_SHELL_SESSION_SOURCE_TYPE,
      },
    }),
    [cwd, routeKind],
  );
  return useSessionCatalogQuery(workspace.client, query, {
    autoLoad: true,
    enabled,
    pollIntervalMs: SESSIONS_POLL_MS,
  });
}

/**
 * Same fetch discipline as the sidebar's git chip: enriched (`wait`) status,
 * last known value kept across a transient failure, refreshed on focus and a
 * visibility-gated slow poll.
 */
function useWorkspaceGitStatus(
  client: DaemonClient,
  cwd: string,
  enabled: boolean,
) {
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const [status, setStatus] = useState<DaemonWorkspaceGitStatus>();
  const failedRef = useRef(false);
  const load = useCallback(async () => {
    if (
      !available ||
      !enabled ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    try {
      const next = await client.workspaceByCwd(cwd).workspaceGit({
        wait: true,
      });
      failedRef.current = false;
      setStatus((current) => retainComputedTreeSummary(current, next));
    } catch (err) {
      if (
        isDaemonUnavailableError(err) ||
        (availability && availability.getSnapshot() !== 'available')
      )
        return;
      if (!failedRef.current) {
        console.warn('[WorkspacesOverviewPanel] git status failed:', err);
        failedRef.current = true;
      }
    }
  }, [availability, available, client, cwd, enabled]);
  useEffect(() => {
    if (!enabled) {
      setStatus(undefined);
      return;
    }
    if (
      !available ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    const cancelSeed = seedWorkspaceGitStatus(client, cwd, setStatus);
    void load();
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, GIT_POLL_MS);
    return () => {
      cancelSeed();
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [availability, available, client, cwd, enabled, load]);
  return status;
}

function NameCell({ workspace }: { workspace: DaemonWorkspaceCapability }) {
  const { t } = useI18n();
  return (
    <span className={styles.nameCell}>
      <span className={styles.nameLabel}>{workspaceLabel(workspace)}</span>
      {workspace.primary && (
        <Badge variant="secondary">
          {t('workspacesOverview.primaryBadge')}
        </Badge>
      )}
      {!workspace.trusted && (
        <Badge variant="outline">{t('sidebar.workspaceUntrusted')}</Badge>
      )}
    </span>
  );
}

function SessionsCell({ workspace }: { workspace: DaemonWorkspaceCapability }) {
  const { t } = useI18n();
  const page = useWorkspaceSessionsPage(workspace.cwd, workspace.trusted);
  if (!workspace.trusted || page.page === undefined) {
    return <span className={styles.muted}>—</span>;
  }
  // Either more pages follow, or the daemon capped its scan; the same
  // union the sidebar's section applies.
  const stats = summarizeSessions(
    page.sessions,
    page.truncated || Boolean(page.nextCursor),
  );
  return (
    <span
      className={styles.statCell}
      title={stats.truncated ? t('workspacesOverview.truncated') : undefined}
    >
      <span>
        {stats.total}
        {stats.truncated ? '+' : ''}
      </span>
      {stats.running > 0 && (
        <Badge variant="secondary">
          {t('workspacesOverview.running', { count: stats.running })}
        </Badge>
      )}
      {stats.attention > 0 && (
        <Badge variant="destructive">
          {t('workspacesOverview.attention', { count: stats.attention })}
        </Badge>
      )}
    </span>
  );
}

function McpCell({ workspace }: { workspace: DaemonWorkspaceCapability }) {
  const { t } = useI18n();
  const ws = useWorkspace();
  const { overview } = useWorkspaceOverview(ws.client, workspace.cwd, {
    enabled: workspace.trusted,
    items: ['mcp'],
  });
  const mcp = overview?.mcp;
  // Disabled servers are excluded from the denominator, matching the
  // sidebar chip's connected/enabled convention (formatOverviewValue).
  const enabled = mcp ? mcp.configured - mcp.disabled : 0;
  if (!workspace.trusted || !mcp || !mcp.initialized) {
    // The runtime discovers MCP servers; before an ACP child is live the
    // daemon answers a placeholder that must read as unknown, never zero.
    return (
      <span className={styles.muted} title={t('sidebar.overview.unknown')}>
        —
      </span>
    );
  }
  return (
    <span className={styles.statCell}>
      <span>{enabled === 0 ? '0' : `${mcp.connected}/${enabled}`}</span>
      {mcp.failed > 0 && (
        <Badge variant="destructive">
          {t('workspacesOverview.mcpFailed', { count: mcp.failed })}
        </Badge>
      )}
    </span>
  );
}

function GitCell({ workspace }: { workspace: DaemonWorkspaceCapability }) {
  const { t } = useI18n();
  const ws = useWorkspace();
  const status = useWorkspaceGitStatus(
    ws.client,
    workspace.cwd,
    workspace.trusted,
  );
  if (!workspace.trusted || status === undefined) {
    return <span className={styles.muted}>—</span>;
  }
  if (!status.branch) {
    return <span className={styles.muted}>—</span>;
  }
  const dirty = hasComputedTreeSummary(status)
    ? (status.staged ?? 0) +
      (status.unstaged ?? 0) +
      (status.untracked ?? 0) +
      (status.conflicted ?? 0)
    : undefined;
  return (
    <span className={styles.statCell}>
      <span className={styles.nameLabel}>{status.branch}</span>
      {dirty === undefined ? (
        <span className={styles.muted}>—</span>
      ) : dirty > 0 ? (
        <span className={styles.muted}>
          {t('workspacesOverview.dirty', { count: dirty })}
        </span>
      ) : null}
    </span>
  );
}

function LastActivityCell({
  workspace,
}: {
  workspace: DaemonWorkspaceCapability;
}) {
  const { t } = useI18n();
  const page = useWorkspaceSessionsPage(workspace.cwd, workspace.trusted);
  if (!workspace.trusted || page.page === undefined) {
    return <span className={styles.muted}>—</span>;
  }
  let latest: string | undefined;
  for (const session of page.sessions) {
    // Mirrors the daemon's getSummaryActivityTime: a live session has no
    // updatedAt until its first terminal publishes; createdAt stands in.
    const activity = session.updatedAt ?? session.createdAt;
    if (activity && (!latest || activity > latest)) {
      latest = activity;
    }
  }
  if (!latest) return <span className={styles.muted}>—</span>;
  return <span>{formatRelativeTime(latest, t)}</span>;
}

export interface WorkspacesOverviewPanelProps {
  onClose: () => void;
  /** Starts a new draft in the row's workspace (every row names one). */
  onNewSession: (workspaceCwd: string) => Promise<boolean> | boolean;
  /** Opens the existing Add-workspace dialog; hidden when not registered. */
  onAddWorkspace?: () => void;
  onError?: (error: unknown, message: string) => void;
  /** Non-fatal warnings about an action that did commit; falls back to `onError`. */
  onWarning?: (message: string) => void;
  initialFocusRef?: Ref<HTMLHeadingElement>;
}

/**
 * Full-page table of every registered workspace: name, path, session counts,
 * MCP health, branch and last activity, with the per-row actions the sidebar
 * offers in its `⋮` menu. Layer B2 of the workspace-overview plan.
 */
export function WorkspacesOverviewPanel({
  onClose,
  onNewSession,
  onAddWorkspace,
  onError,
  onWarning,
  initialFocusRef,
}: WorkspacesOverviewPanelProps) {
  const { t } = useI18n();
  const connection = useConnection();
  const workspace = useWorkspace();
  const workspaceActions = useWorkspaceActions();
  const catalogController = useSessionCatalogController(workspace.client);
  const [creatingCwd, setCreatingCwd] = useState<string | null>(null);

  const workspaces = useMemo(
    () =>
      (workspace.capabilities?.workspaces ?? []).filter(
        (entry) => entry.kind !== 'live',
      ),
    [workspace.capabilities?.workspaces],
  );
  const removalEnabled = Boolean(
    connection.capabilities?.features?.includes('workspace_runtime_removal'),
  );
  const trustGrantEnabled = Boolean(
    connection.capabilities?.features?.includes('workspace_trust_grant'),
  );

  const reportError = useCallback(
    (error: unknown, message: string) => {
      if (onError) onError(error, message);
      else console.error(message, error);
    },
    [onError],
  );

  const removal = useWorkspaceRemoval({
    removeWorkspace: (workspaceId, options) =>
      workspaceActions.removeWorkspace(workspaceId, options),
    onRemoved: async (removed) => {
      catalogController.invalidateWorkspace(removed.cwd);
      try {
        await workspace.refreshCapabilities?.();
      } catch {
        // The mutation already converged; a later refresh will reconcile,
        // same contract as the sidebar's reconcileRemovedWorkspace.
      }
    },
    onError: reportError,
    errorMessage: t('sidebar.removeWorkspaceError'),
    onWarning: (message) =>
      onWarning ? onWarning(message) : reportError(new Error(message), message),
    discoveryRecordWarningMessage: t(
      'sidebar.removeWorkspaceDiscoveryRecordWarning',
    ),
    blockForce: (candidate) =>
      Boolean(connection.sessionId) &&
      connection.workspaceCwd === candidate.cwd,
  });

  const handleNewSession = useCallback(
    (ws: DaemonWorkspaceCapability) => {
      if (creatingCwd !== null) return;
      setCreatingCwd(ws.cwd);
      void (async () => {
        try {
          await onNewSession(ws.cwd);
        } finally {
          setCreatingCwd(null);
        }
      })();
    },
    [creatingCwd, onNewSession],
  );

  const { trustPendingCwd, grantTrust: handleGrantTrust } =
    useWorkspaceTrustGrant({
      client: workspace.client,
      workspaces,
      refreshCapabilities: workspace.refreshCapabilities,
      onError: reportError,
      errorMessage: t('workspacesOverview.trustFailed'),
    });

  const columns = useMemo<ColumnDef<DaemonWorkspaceCapability>[]>(
    () => [
      {
        id: 'name',
        header: t('workspacesOverview.column.name'),
        cell: ({ row }) => <NameCell workspace={row.original} />,
        meta: {
          width: 180,
          fluidWeight: 2,
        } satisfies DataTableColumnMeta<DaemonWorkspaceCapability>,
      },
      {
        id: 'path',
        header: t('workspacesOverview.column.path'),
        cell: ({ row }) => (
          <span className={styles.pathCell} title={row.original.cwd}>
            {row.original.cwd}
          </span>
        ),
        meta: {
          width: 220,
          fluidWeight: 3,
        } satisfies DataTableColumnMeta<DaemonWorkspaceCapability>,
      },
      {
        id: 'sessions',
        header: t('workspacesOverview.column.sessions'),
        cell: ({ row }) => <SessionsCell workspace={row.original} />,
        meta: {
          width: 150,
        } satisfies DataTableColumnMeta<DaemonWorkspaceCapability>,
      },
      {
        id: 'mcp',
        header: t('workspacesOverview.column.mcp'),
        cell: ({ row }) => <McpCell workspace={row.original} />,
        meta: {
          width: 110,
        } satisfies DataTableColumnMeta<DaemonWorkspaceCapability>,
      },
      {
        id: 'git',
        header: t('workspacesOverview.column.git'),
        cell: ({ row }) => <GitCell workspace={row.original} />,
        meta: {
          width: 150,
        } satisfies DataTableColumnMeta<DaemonWorkspaceCapability>,
      },
      {
        id: 'lastActivity',
        header: t('workspacesOverview.column.lastActivity'),
        cell: ({ row }) => <LastActivityCell workspace={row.original} />,
        meta: {
          width: 130,
        } satisfies DataTableColumnMeta<DaemonWorkspaceCapability>,
      },
      {
        id: 'actions',
        header: t('workspacesOverview.column.actions'),
        cell: ({ row }) => {
          const ws = row.original;
          const removeDisabledReason = resolveWorkspaceRemovalDisabledReason(
            ws,
            removalEnabled,
            {
              primary: t('sidebar.removeWorkspacePrimaryDisabled'),
              static: t('sidebar.removeWorkspaceStaticDisabled'),
            },
          );
          const canRemove = removalEnabled && !removeDisabledReason;
          return (
            <span className={styles.actionsCell}>
              {!ws.trusted && trustGrantEnabled ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={trustPendingCwd !== null}
                  onClick={() => handleGrantTrust(ws)}
                >
                  {trustPendingCwd === ws.cwd
                    ? t('workspacesOverview.trusting')
                    : t('workspacesOverview.trust')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!ws.trusted || creatingCwd !== null}
                  onClick={() => handleNewSession(ws)}
                >
                  {t('workspacesOverview.newTask')}
                </Button>
              )}
              {canRemove ? (
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={t('workspacesOverview.remove')}
                  title={t('workspacesOverview.remove')}
                  disabled={removal.submitting}
                  onClick={() => removal.request(ws)}
                >
                  <Trash2Icon />
                </Button>
              ) : removeDisabledReason ? (
                <Popover>
                  <PopoverTrigger asChild>
                    <span className="inline-flex" title={removeDisabledReason}>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="pointer-events-none"
                        aria-label={`${t('workspacesOverview.remove')}: ${removeDisabledReason}`}
                        title={removeDisabledReason}
                        disabled
                      >
                        <Trash2Icon />
                      </Button>
                    </span>
                  </PopoverTrigger>
                  <PopoverContent
                    side="top"
                    align="end"
                    className="w-auto max-w-xs text-xs"
                  >
                    {removeDisabledReason}
                  </PopoverContent>
                </Popover>
              ) : null}
            </span>
          );
        },
        meta: {
          width: 170,
          headerClassName: 'text-end',
        } satisfies DataTableColumnMeta<DaemonWorkspaceCapability>,
      },
    ],
    [
      creatingCwd,
      handleGrantTrust,
      handleNewSession,
      removal,
      removalEnabled,
      t,
      trustGrantEnabled,
      trustPendingCwd,
    ],
  );

  const table = useReactTable({
    data: workspaces,
    columns,
    getRowId: (row) => row.id,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <TooltipProvider>
      <div className={styles.page} data-testid="workspaces-overview-panel">
        <header className={styles.pageHeader}>
          <Button
            variant="ghost"
            size="icon"
            className={styles.backButton}
            onClick={onClose}
            aria-label={t('workspacesOverview.back')}
          >
            <ArrowLeftIcon className="rtl:-scale-x-100" />
          </Button>
          <h1 ref={initialFocusRef} tabIndex={-1} className={styles.title}>
            {t('workspacesOverview.title')}
          </h1>
        </header>
        <div className={styles.pageBody}>
          <div className={styles.toolbar}>
            <p className={styles.count}>
              {t('workspacesOverview.count', { count: workspaces.length })}
            </p>
            {onAddWorkspace && (
              <span className={styles.toolbarActions}>
                <Button size="sm" variant="outline" onClick={onAddWorkspace}>
                  <PlusIcon />
                  {t('sidebar.addWorkspace')}
                </Button>
              </span>
            )}
          </div>
          <DataTable table={table} />
        </div>
        <WorkspaceRemovalDialog
          removal={removal}
          currentSessionInCandidate={
            Boolean(connection.sessionId) &&
            connection.workspaceCwd === removal.candidate?.cwd
          }
        />
      </div>
    </TooltipProvider>
  );
}
