/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import {
  ActivityIcon,
  AlertCircleIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  FolderGit2Icon,
  GitBranchIcon,
  HelpCircleIcon,
  LayersIcon,
  ServerIcon,
  ShieldAlertIcon,
  TerminalIcon,
  WrenchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { TaskStatusBadge } from '../../tasks-core/TaskStatusBadge';
import { SessionPrBadge } from '../SessionPrBadge';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import type {
  SessionCardStatus,
  SessionOverviewFilter,
} from '../overview/overview-model';
import {
  FLEET_PROVIDER_FILTERS,
  matchesManagedFleetFilter,
  matchesManagedFleetSearch,
  type FleetProviderFilter,
  type ManagedFleetPendingItem,
  type ManagedFleetSessionItem,
  type ManagedFleetTaskPreview,
} from './managed-fleet-adapter';
import type { ManagedFleetState } from './use-managed-fleet';
import styles from './ManagedFleetSection.module.css';

const KNOWN_TASK_KINDS = new Set<ManagedFleetTaskPreview['kind']>([
  'child_agent',
  'workflow',
  'background_shell',
  'monitor',
  'automation_run',
  'channel_delivery',
]);

const KNOWN_TASK_STATES = new Set([
  'pending',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'degraded',
  'recovery_blocked',
]);

function taskKindLabel(
  t: ReturnType<typeof useI18n>['t'],
  kind: ManagedFleetTaskPreview['kind'],
): string {
  return t(`managed.tasks.kind.${KNOWN_TASK_KINDS.has(kind) ? kind : 'other'}`);
}

function taskStateLabel(
  t: ReturnType<typeof useI18n>['t'],
  state: string,
): string {
  return KNOWN_TASK_STATES.has(state)
    ? t(`managed.tasks.state.${state}`)
    : state;
}

function formatEpochRelativeTime(
  ms: number | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  return formatRelativeTime(new Date(ms).toISOString(), t);
}

function statusLabelFor(
  t: ReturnType<typeof useI18n>['t'],
  status: SessionCardStatus,
): string {
  switch (status) {
    case 'needsApproval':
      return t('sessionsOverview.status.needsApproval');
    case 'askUserQuestion':
      return t('sessionsOverview.status.askUserQuestion');
    case 'error':
      return t('sessionsOverview.status.error');
    case 'running':
      return t('sessionsOverview.status.running');
    case 'idle':
      return t('sessionsOverview.status.idle');
  }
}

export interface ManagedFleetProviderTabsProps {
  readonly value: FleetProviderFilter;
  readonly onChange: (next: FleetProviderFilter) => void;
  readonly localCount: number;
  readonly managedCount: number;
  readonly managedAttentionCount: number;
}

export const ManagedFleetProviderTabs = React.forwardRef<
  HTMLDivElement,
  ManagedFleetProviderTabsProps
>(function ManagedFleetProviderTabs(
  { value, onChange, localCount, managedCount, managedAttentionCount },
  ref,
) {
  const { t } = useI18n();
  const counts: Record<FleetProviderFilter, number> = {
    all: localCount + managedCount,
    local: localCount,
    managed: managedCount,
  };

  return (
    <div
      ref={ref}
      className={`${styles.providerBar} ${styles.touchControls}`}
      role="group"
      aria-label={t('sessionsOverview.fleet.providerFilterLabel')}
      data-web-shell-fleet-provider-tabs
    >
      {FLEET_PROVIDER_FILTERS.map((filter) => (
        <Button
          key={filter}
          type="button"
          size="sm"
          variant={value === filter ? 'secondary' : 'outline'}
          aria-pressed={value === filter}
          data-web-shell-fleet-provider-filter={filter}
          onClick={() => onChange(filter)}
        >
          {filter === 'local' && <ServerIcon data-icon="inline-start" />}
          {filter === 'managed' && <CloudIcon data-icon="inline-start" />}
          <span>{t(`sessionsOverview.fleet.provider.${filter}`)}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {counts[filter]}
          </span>
          {filter === 'managed' && managedAttentionCount > 0 && (
            <span
              className={styles.providerAttentionDot}
              data-web-shell-fleet-managed-attention-count
            >
              {managedAttentionCount}
            </span>
          )}
        </Button>
      ))}
    </div>
  );
});

export interface ManagedFleetSectionHeaderProps {
  readonly provider: 'local' | 'managed';
  readonly count: number;
}

export const ManagedFleetSectionHeader = React.forwardRef<
  HTMLDivElement,
  ManagedFleetSectionHeaderProps
>(function ManagedFleetSectionHeader({ provider, count }, ref) {
  const { t } = useI18n();
  return (
    <div
      ref={ref}
      className={styles.sectionHeader}
      data-web-shell-fleet-section-header={provider}
    >
      <div className={styles.sectionHeaderTitle}>
        <Badge
          variant="outline"
          className={
            provider === 'managed'
              ? styles.providerBadgeManaged
              : styles.providerBadgeLocal
          }
          data-web-shell-fleet-provider={provider}
        >
          {provider === 'managed' ? (
            <CloudIcon className="size-3" aria-hidden="true" />
          ) : (
            <ServerIcon className="size-3" aria-hidden="true" />
          )}
          {t(`sessionsOverview.fleet.providerBadge.${provider}`)}
        </Badge>
        <span>
          {t(
            provider === 'managed'
              ? 'sessionsOverview.fleet.managedSectionTitle'
              : 'sessionsOverview.fleet.localSectionTitle',
          )}
        </span>
        <span className="tabular-nums">({count})</span>
      </div>
    </div>
  );
});

export interface ManagedFleetPendingQueueProps {
  readonly items: readonly ManagedFleetPendingItem[];
  readonly searchQuery: string;
  readonly statusFilter: SessionOverviewFilter;
  readonly onOpenSession?: (sessionId: string, workspaceId?: string) => void;
}

export const ManagedFleetPendingQueue = React.forwardRef<
  HTMLElement,
  ManagedFleetPendingQueueProps
>(function ManagedFleetPendingQueue(
  { items, searchQuery, statusFilter, onOpenSession },
  ref,
) {
  const { t } = useI18n();
  if (
    (statusFilter !== 'all' && statusFilter !== 'attention') ||
    items.length === 0
  ) {
    return null;
  }

  const query = searchQuery.trim().toLowerCase();
  const visible = query
    ? items.filter(
        (item) =>
          item.sessionTitle.toLowerCase().includes(query) ||
          item.workspaceLabel.toLowerCase().includes(query) ||
          item.ownerSessionId.toLowerCase().includes(query) ||
          item.summary.toLowerCase().includes(query) ||
          item.toolName?.toLowerCase().includes(query),
      )
    : items;

  if (visible.length === 0) return null;

  return (
    <section
      ref={ref}
      className={`${styles.pendingQueue} ${styles.touchControls}`}
      aria-label={t('sessionsOverview.fleet.pendingQueueTitle', {
        count: visible.length,
      })}
      data-web-shell-managed-pending-queue
    >
      <div className={styles.pendingQueueHeader}>
        <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span>
          {t('sessionsOverview.fleet.pendingQueueTitle', {
            count: visible.length,
          })}
        </span>
      </div>
      <div className={styles.pendingQueueList}>
        {visible.map((item) => (
          <div
            key={`${item.ownerSessionId}:${item.actionId}`}
            className={styles.pendingQueueItem}
            data-web-shell-managed-pending-item={item.actionId}
            data-web-shell-managed-pending-kind={item.kind}
          >
            <div className={styles.pendingQueueBody}>
              <div className={styles.pendingQueueMeta}>
                <Badge
                  variant="outline"
                  className={styles.providerBadgeManaged}
                  data-web-shell-fleet-provider="managed"
                >
                  {t('sessionsOverview.fleet.providerBadge.managed')}
                </Badge>
                <Badge variant="outline" className={styles.pillWarning}>
                  {item.kind === 'question' ? (
                    <HelpCircleIcon className="size-3" aria-hidden="true" />
                  ) : (
                    <ShieldAlertIcon className="size-3" aria-hidden="true" />
                  )}
                  {t(
                    item.kind === 'question'
                      ? 'sessionsOverview.fleet.pendingQuestionBadge'
                      : 'sessionsOverview.fleet.pendingApprovalBadge',
                  )}
                </Badge>
                {item.isChildSession && (
                  <Badge variant="outline">
                    {t('sessionsOverview.fleet.childSessionBadge')}
                  </Badge>
                )}
                <span className="font-medium text-foreground truncate max-w-[260px]">
                  {item.sessionTitle}
                </span>
                {item.workspaceLabel && (
                  <span className="text-muted-foreground truncate max-w-[180px]">
                    · {item.workspaceLabel}
                  </span>
                )}
              </div>
              <div className={styles.pendingQueueSummary} title={item.summary}>
                {item.summary}
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!onOpenSession}
              data-web-shell-managed-pending-open={item.ownerSessionId}
              onClick={() =>
                onOpenSession?.(item.ownerSessionId, item.workspaceId)
              }
            >
              {t('sessionsOverview.fleet.respondAction')}
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
});

function ManagedStatusIndicator({
  status,
}: {
  readonly status: SessionCardStatus;
}) {
  const { t } = useI18n();
  const label = statusLabelFor(t, status);
  const toneClass =
    status === 'needsApproval' || status === 'askUserQuestion'
      ? styles.statusAttention
      : status === 'error'
        ? styles.statusError
        : status === 'running'
          ? styles.statusRunning
          : styles.statusIdle;

  return (
    <span
      className={`${styles.statusCell} ${toneClass}`}
      data-web-shell-managed-status={status}
      title={label}
    >
      {status === 'running' && (
        <span className={styles.spinner} aria-hidden="true" />
      )}
      {status === 'needsApproval' && (
        <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
      )}
      {status === 'askUserQuestion' && (
        <HelpCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
      )}
      {status === 'error' && (
        <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
      )}
      <span>{label}</span>
    </span>
  );
}

function ManagedFleetSessionRow({
  item,
  expanded,
  onToggleExpand,
  onOpenSession,
}: {
  readonly item: ManagedFleetSessionItem;
  readonly expanded: boolean;
  readonly onToggleExpand: (sessionId: string) => void;
  readonly onOpenSession?: (sessionId: string, workspaceId?: string) => void;
}) {
  const { t } = useI18n();
  const hasAttention =
    item.pendingApprovals.length > 0 || item.pendingQuestions.length > 0;
  const git = item.git;
  const showWorktreeState =
    git?.worktreeState !== undefined && git.worktreeState !== 'ready';
  const worktreeStateKey = showWorktreeState
    ? `sessionsOverview.fleet.worktreeState.${git.worktreeState}`
    : undefined;
  const workspaceDisplay = item.workspaceLabel
    ? item.cwdRelative
      ? `${item.workspaceLabel} / ${item.cwdRelative}`
      : item.workspaceLabel
    : t('sessionsOverview.fleet.noWorkspace');

  const showSharedGit = Boolean(
    git?.sharedLocalWorkspaceLabel &&
      (git.sharedLocalDirtyCount !== undefined ||
        (git.sharedLocalAhead ?? 0) > 0 ||
        (git.sharedLocalBehind ?? 0) > 0),
  );

  const hasSignals =
    item.tasks.childAgents > 0 ||
    item.tasks.backgroundShells > 0 ||
    item.tasks.monitors > 0 ||
    item.tasks.workflows > 0 ||
    item.tasks.other > 0 ||
    item.tasks.failedCount > 0 ||
    item.tasks.items.length > 0 ||
    Boolean(item.activity?.latestToolName) ||
    showSharedGit ||
    (git?.readOnlyPrs.length ?? 0) > 0 ||
    Boolean(item.failureMessage);

  return (
    <div
      className={`${styles.fleetRow} ${styles.touchControls}`}
      data-web-shell-managed-fleet-row={item.sessionId}
      data-web-shell-fleet-provider="managed"
    >
      <div className={styles.fleetRowMain}>
        <div className={styles.fleetRowIdentity}>
          <div className={styles.fleetTitleRow}>
            <Badge
              variant="outline"
              className={styles.providerBadgeManaged}
              data-web-shell-fleet-provider-badge="managed"
            >
              <CloudIcon className="size-3" aria-hidden="true" />
              {t('sessionsOverview.fleet.providerBadge.managed')}
            </Badge>
            <button
              type="button"
              className={styles.fleetTitleButton}
              data-web-shell-managed-session-title
              title={item.title}
              disabled={!onOpenSession}
              onClick={() => onOpenSession?.(item.sessionId, item.workspaceId)}
            >
              {item.title}
            </button>
            {item.isCurrent && (
              <Badge
                variant="secondary"
                className={styles.pillSuccess}
                data-web-shell-managed-current
              >
                {t('sessionsOverview.current')}
              </Badge>
            )}
          </div>

          <div className={styles.fleetMetaRow}>
            <span
              className="truncate max-w-[260px]"
              data-web-shell-managed-workspace
              title={workspaceDisplay}
            >
              {workspaceDisplay}
            </span>
            {git?.branch && (
              <>
                <span aria-hidden="true">·</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      className={styles.fleetBranchChip}
                      data-web-shell-managed-git-branch
                    >
                      <GitBranchIcon
                        className="size-3 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className={styles.fleetBranchName}>
                        {git.branch}
                      </span>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    {git.source === 'worktree'
                      ? `${t('sessionsOverview.fleet.worktreeLabel')}: ${git.branch}${git.baseCommit ? ` (${git.baseCommit})` : ''}`
                      : `${git.branch}${git.baseCommit ? ` (${git.baseCommit})` : ''}`}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            {worktreeStateKey && (
              <Badge
                variant="outline"
                className={
                  git?.worktreeState === 'failed' ||
                  git?.worktreeState === 'blocked'
                    ? styles.pillError
                    : styles.pillMuted
                }
                data-web-shell-managed-worktree-state={git?.worktreeState}
              >
                {t(worktreeStateKey)}
              </Badge>
            )}
          </div>
        </div>

        <div className={styles.fleetRowRight}>
          <ManagedStatusIndicator status={item.status} />
          <span
            className="text-xs text-muted-foreground tabular-nums whitespace-nowrap"
            data-web-shell-managed-updated
          >
            {formatEpochRelativeTime(item.updatedAt, t)}
          </span>
          <Button
            type="button"
            size="sm"
            variant={hasAttention ? 'secondary' : 'outline'}
            disabled={!onOpenSession}
            data-web-shell-managed-open={item.sessionId}
            onClick={() => onOpenSession?.(item.sessionId, item.workspaceId)}
          >
            {t(
              hasAttention
                ? 'sessionsOverview.fleet.respondAction'
                : 'sessionsOverview.fleet.openAction',
            )}
          </Button>
        </div>
      </div>

      {hasSignals && (
        <div
          className={styles.fleetSignalsRow}
          data-web-shell-managed-signals={item.sessionId}
        >
          {item.tasks.childAgents > 0 && (
            <span
              className={`${styles.pill} ${styles.pillInfo}`}
              data-web-shell-managed-task-pill="child_agent"
            >
              <BotIcon className="size-3" aria-hidden="true" />
              {t('sessionsOverview.fleet.tasks.childAgents', {
                count: item.tasks.childAgents,
              })}
            </span>
          )}
          {item.tasks.backgroundShells > 0 && (
            <span
              className={`${styles.pill} ${styles.pillInfo}`}
              data-web-shell-managed-task-pill="background_shell"
            >
              <TerminalIcon className="size-3" aria-hidden="true" />
              {t('sessionsOverview.fleet.tasks.backgroundShells', {
                count: item.tasks.backgroundShells,
              })}
            </span>
          )}
          {item.tasks.monitors > 0 && (
            <span
              className={`${styles.pill} ${styles.pillInfo}`}
              data-web-shell-managed-task-pill="monitor"
            >
              <ActivityIcon className="size-3" aria-hidden="true" />
              {t('sessionsOverview.fleet.tasks.monitors', {
                count: item.tasks.monitors,
              })}
            </span>
          )}
          {item.tasks.workflows > 0 && (
            <span
              className={`${styles.pill} ${styles.pillInfo}`}
              data-web-shell-managed-task-pill="workflow"
            >
              <LayersIcon className="size-3" aria-hidden="true" />
              {t('sessionsOverview.fleet.tasks.workflows', {
                count: item.tasks.workflows,
              })}
            </span>
          )}
          {item.tasks.other > 0 && (
            <span
              className={`${styles.pill} ${styles.pillMuted}`}
              data-web-shell-managed-task-pill="other"
            >
              {t('sessionsOverview.fleet.tasks.other', {
                count: item.tasks.other,
              })}
            </span>
          )}
          {item.tasks.failedCount > 0 && (
            <span
              className={`${styles.pill} ${styles.pillError}`}
              data-web-shell-managed-task-pill="failed"
            >
              <AlertCircleIcon className="size-3" aria-hidden="true" />
              {t('sessionsOverview.fleet.tasks.failed', {
                count: item.tasks.failedCount,
              })}
            </span>
          )}
          {item.activity?.latestToolName && (
            <span
              className={`${styles.pill} ${styles.pillMuted}`}
              data-web-shell-managed-running-tool
            >
              <WrenchIcon className="size-3" aria-hidden="true" />
              {t('sessionsOverview.fleet.activity.runningTool', {
                name: item.activity.latestToolName,
              })}
            </span>
          )}
          {showSharedGit && git && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  className={`${styles.pill} ${styles.pillMuted}`}
                  data-web-shell-managed-shared-git
                >
                  <FolderGit2Icon className="size-3" aria-hidden="true" />
                  {git.sharedLocalDirtyCount !== undefined &&
                    git.sharedLocalDirtyCount > 0 && (
                      <span>
                        {t('sessionsOverview.fleet.sharedGitDirty', {
                          count: git.sharedLocalDirtyCount,
                        })}
                      </span>
                    )}
                  {(git.sharedLocalAhead ?? 0) > 0 && (
                    <span>
                      {t('sessionsOverview.fleet.sharedGitAhead', {
                        count: git.sharedLocalAhead!,
                      })}
                    </span>
                  )}
                  {(git.sharedLocalBehind ?? 0) > 0 && (
                    <span>
                      {t('sessionsOverview.fleet.sharedGitBehind', {
                        count: git.sharedLocalBehind!,
                      })}
                    </span>
                  )}
                  {git.sharedLocalDirtyCount === 0 &&
                    !(git.sharedLocalAhead ?? 0) &&
                    !(git.sharedLocalBehind ?? 0) && (
                      <span>{t('sessionsOverview.fleet.sharedGitBadge')}</span>
                    )}
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {t('sessionsOverview.fleet.sharedGitBadge')}
              </TooltipContent>
            </Tooltip>
          )}
          {git && git.readOnlyPrs.length > 0 && (
            <span
              className="inline-flex items-center gap-1"
              title={t('sessionsOverview.fleet.readOnlyPrHint')}
              data-web-shell-managed-readonly-pr
            >
              <SessionPrBadge
                prs={[...git.readOnlyPrs]}
                sessionId={item.sessionId}
              />
            </span>
          )}
          {item.failureMessage && (
            <span
              className={`${styles.pill} ${styles.pillError}`}
              title={item.failureMessage}
              data-web-shell-managed-failure
            >
              {item.failureMessage}
            </span>
          )}
          {item.tasks.items.length > 0 && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={expanded}
              data-web-shell-managed-tasks-toggle={item.sessionId}
              onClick={() => onToggleExpand(item.sessionId)}
            >
              {expanded ? (
                <ChevronDownIcon data-icon="inline-start" />
              ) : (
                <ChevronRightIcon data-icon="inline-start" />
              )}
              {expanded
                ? t('sessionsOverview.fleet.tasks.collapse')
                : t('sessionsOverview.fleet.tasks.expand', {
                    count: item.tasks.items.length,
                  })}
            </Button>
          )}
        </div>
      )}

      {expanded && item.tasks.items.length > 0 && (
        <div
          className={styles.taskDrawer}
          data-web-shell-managed-tasks-drawer={item.sessionId}
        >
          {item.tasks.items.map((task) => (
            <div
              key={task.taskId}
              className={styles.taskDrawerRow}
              data-web-shell-managed-task-item={task.taskId}
            >
              <div className={styles.taskDrawerLeft}>
                <span className="font-medium text-foreground">
                  {taskKindLabel(t, task.kind)}
                </span>
                <TaskStatusBadge
                  status={task.state}
                  label={taskStateLabel(t, task.state)}
                />
                {task.stopRequested && (
                  <Badge variant="outline">
                    {t('sessionsOverview.fleet.tasks.stopRequested')}
                  </Badge>
                )}
                <span className="font-mono text-muted-foreground">
                  {task.taskId}
                </span>
              </div>
              <span className="text-muted-foreground tabular-nums">
                {formatEpochRelativeTime(task.updatedAt, t)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface ManagedFleetSectionProps {
  readonly fleet: ManagedFleetState;
  readonly statusFilter: SessionOverviewFilter;
  readonly searchQuery: string;
  readonly showSectionHeader: boolean;
  readonly onOpenSession?: (sessionId: string, workspaceId?: string) => void;
}

export const ManagedFleetSection = React.forwardRef<
  HTMLElement,
  ManagedFleetSectionProps
>(function ManagedFleetSection(
  { fleet, statusFilter, searchQuery, showSectionHeader, onOpenSession },
  ref,
) {
  const { t } = useI18n();
  const [expandedIds, setExpandedIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleExpand = React.useCallback((sessionId: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  const filteredSessions = React.useMemo(
    () =>
      fleet.snapshot.sessions.filter(
        (item) =>
          matchesManagedFleetSearch(item, searchQuery) &&
          matchesManagedFleetFilter(item, statusFilter),
      ),
    [fleet.snapshot.sessions, searchQuery, statusFilter],
  );

  return (
    <TooltipProvider delayDuration={300}>
      <section
        ref={ref}
        className={styles.fleetSection}
        aria-label={t('sessionsOverview.fleet.managedSectionTitle')}
        data-web-shell-managed-fleet-section
      >
        {showSectionHeader && (
          <ManagedFleetSectionHeader
            provider="managed"
            count={filteredSessions.length}
          />
        )}

        {fleet.error && (
          <div
            className={styles.notice}
            role="alert"
            data-web-shell-managed-error
          >
            <span>
              {t('sessionsOverview.fleet.loadFailed')}: {fleet.error.message}
            </span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => void fleet.reload()}
            >
              {t('sessionsOverview.fleet.retry')}
            </Button>
          </div>
        )}

        {fleet.snapshot.partialWarnings.length > 0 && (
          <div
            className={styles.notice}
            role="status"
            data-web-shell-managed-partial-warning
          >
            <span>
              {t('sessionsOverview.fleet.partialWarning', {
                details: fleet.snapshot.partialWarnings.join(', '),
              })}
            </span>
          </div>
        )}

        {fleet.loading && fleet.snapshot.sessions.length === 0 ? (
          <div
            className={styles.empty}
            role="status"
            data-web-shell-managed-loading
          >
            {t('sessionsOverview.fleet.loading')}
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className={styles.empty} data-web-shell-managed-empty>
            {fleet.snapshot.sessions.length > 0
              ? t('sessionsOverview.fleet.noMatches')
              : t('sessionsOverview.fleet.empty')}
          </div>
        ) : (
          <div className={styles.fleetList} data-web-shell-managed-fleet-list>
            {filteredSessions.map((item) => (
              <ManagedFleetSessionRow
                key={item.sessionId}
                item={item}
                expanded={expandedIds.has(item.sessionId)}
                onToggleExpand={toggleExpand}
                onOpenSession={onOpenSession}
              />
            ))}
          </div>
        )}

        {fleet.snapshot.truncated && (
          <div
            className="text-xs text-muted-foreground"
            data-web-shell-managed-truncated
          >
            {t('sessionsOverview.fleet.truncatedNotice', {
              count: fleet.snapshot.sessions.length,
            })}
          </div>
        )}
      </section>
    </TooltipProvider>
  );
});
