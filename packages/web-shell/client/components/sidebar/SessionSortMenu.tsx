import { ListFilterIcon } from 'lucide-react';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { workspaceLabel } from '../../utils/workspace';
import {
  MANAGED_WORKSPACE_FILTER_PREFIX,
  isManagedWorkspaceFilter,
  managedWorkspaceIdFromFilter,
  toManagedWorkspaceFilterValue,
  type ManagedSidebarWorkspaceOption,
} from '../managed/managed-sidebar-bridge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import type { SessionSort } from './session-family-time';
import {
  SIDEBAR_STATUS_FILTER_ORDER,
  SessionStatusIcon,
  type SessionStatusFilter,
  type SessionStatusFilterCounts,
  type SidebarSessionStatusKind,
} from './SessionStatusIcon';

export type { SessionSort, SessionStatusFilter, SessionStatusFilterCounts };
export type SessionGroupBy = 'workspace' | 'activityDate';
export type WorkspaceFilter =
  | 'all'
  | 'standalone'
  | `workspace:${string}`
  | `managed:${string}`;

export function sessionSortStamp(
  session: DaemonSessionSummary,
  sortBy?: SessionSort,
) {
  if (!session.isArchived && sortBy === 'createdAt')
    return session.createdAt || session.updatedAt;
  if (!session.isArchived && session.groupSortAt) return session.groupSortAt;
  if (!session.isArchived && sortBy === 'lastUserPromptAt')
    return session.lastUserPromptAt || session.updatedAt || session.createdAt;
  if (!session.isArchived && sortBy === 'recencyAt')
    return session.recencyAt || session.updatedAt || session.createdAt;
  return session.updatedAt || session.createdAt;
}

export function readSessionSort(
  host: string,
  fallback: SessionSort = 'updatedAt',
): SessionSort {
  try {
    const stored = localStorage.getItem(`web-shell:session-sort:${host}`);
    return stored === 'lastUserPromptAt' ||
      stored === 'updatedAt' ||
      stored === 'createdAt' ||
      stored === 'recencyAt'
      ? stored
      : fallback;
  } catch {
    return fallback;
  }
}

export function resolveSessionSort(
  host: string,
  features: readonly string[] = [],
  preference?: SessionSort,
): SessionSort {
  const recency = features.includes('session_recency_sort');
  const preferred = preference ?? readSessionSort(host, 'recencyAt');
  if (preferred === 'recencyAt' && !recency) return 'updatedAt';
  if (
    preferred === 'createdAt' &&
    !features.includes('session_created_at_sort')
  )
    return recency ? 'recencyAt' : 'updatedAt';
  if (
    preferred === 'lastUserPromptAt' &&
    !features.includes('session_last_user_prompt_sort')
  )
    return recency ? 'recencyAt' : 'updatedAt';
  return preferred;
}

export function resolveSessionSortState(
  host: string,
  features: readonly string[] = [],
  preference?: SessionSort,
) {
  const questionEnabled = features.includes('session_last_user_prompt_sort');
  const recencyEnabled = features.includes('session_recency_sort');
  const createdAtEnabled = features.includes('session_created_at_sort');
  const sessionSort = resolveSessionSort(host, features, preference);
  const recencySort = recencyEnabled ? ('recencyAt' as const) : undefined;
  return {
    questionEnabled,
    recencyEnabled,
    createdAtEnabled,
    sortEnabled: questionEnabled || recencyEnabled || createdAtEnabled,
    sessionSort,
    requestSort:
      sessionSort === 'updatedAt' && !questionEnabled ? undefined : sessionSort,
    recencySort,
    catalogSort: sessionSort === 'createdAt' ? sessionSort : recencySort,
  };
}

export function writeSessionSort(host: string, sort: SessionSort): void {
  try {
    localStorage.setItem(`web-shell:session-sort:${host}`, sort);
  } catch {
    // Storage may be disabled by an embedding host.
  }
}

export function readSessionGroupBy(host: string): SessionGroupBy {
  try {
    return localStorage.getItem(`web-shell:session-group-by:${host}`) ===
      'activityDate'
      ? 'activityDate'
      : 'workspace';
  } catch {
    return 'workspace';
  }
}

export function writeSessionGroupBy(
  host: string,
  groupBy: SessionGroupBy,
): void {
  try {
    localStorage.setItem(`web-shell:session-group-by:${host}`, groupBy);
  } catch {
    // Storage may be disabled by an embedding host.
  }
}

export function readWorkspaceFilter(host: string): WorkspaceFilter {
  try {
    const value = localStorage.getItem(`web-shell:workspace-filter:${host}`);
    return value === 'standalone' ||
      (value?.startsWith('workspace:') && value.length > 'workspace:'.length) ||
      (value ? isManagedWorkspaceFilter(value) : false)
      ? (value as WorkspaceFilter)
      : 'all';
  } catch {
    return 'all';
  }
}

export function writeWorkspaceFilter(
  host: string,
  filter: WorkspaceFilter,
): void {
  try {
    localStorage.setItem(`web-shell:workspace-filter:${host}`, filter);
  } catch {
    // Storage may be disabled by an embedding host.
  }
}

function statusFilterLabel(
  value: SessionStatusFilter,
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (value) {
    case 'all':
      return t('sidebar.filterAll');
    case 'approval':
      return t('sidebar.waitingForApproval');
    case 'question':
      return t('sidebar.userInputNeeded');
    case 'error':
      return t('sessionsOverview.status.error');
    case 'retrying':
      return t('sessionsOverview.status.retrying');
    case 'running':
      return t('sidebar.running');
    case 'background':
      return t('sessionsOverview.progress.background');
    case 'unread':
      return t('sidebar.completedUnread');
  }
}

export function SessionSortMenu({
  detailed,
  onDetailedChange,
  value,
  onChange,
  workspaceValue,
  onWorkspaceChange,
  groupValue,
  onGroupChange,
  groupEnabled,
  workspaces,
  managedWorkspaces = [],
  sortEnabled = true,
  recencyEnabled = false,
  createdAtEnabled = false,
  questionEnabled = true,
  statusFilter = 'all',
  onStatusFilterChange,
  statusCounts,
  triggerClassName = 'rounded-lg p-2 hover:bg-accent',
}: {
  detailed: boolean;
  onDetailedChange: (next: boolean) => void;
  value: SessionSort;
  onChange: (value: SessionSort) => void;
  workspaceValue: WorkspaceFilter;
  onWorkspaceChange: (value: WorkspaceFilter) => void;
  groupValue: SessionGroupBy;
  onGroupChange: (value: SessionGroupBy) => void;
  groupEnabled: boolean;
  workspaces: readonly DaemonWorkspaceCapability[];
  managedWorkspaces?: readonly ManagedSidebarWorkspaceOption[];
  sortEnabled?: boolean;
  recencyEnabled?: boolean;
  createdAtEnabled?: boolean;
  questionEnabled?: boolean;
  statusFilter?: SessionStatusFilter;
  onStatusFilterChange?: (value: SessionStatusFilter) => void;
  statusCounts?: SessionStatusFilterCounts;
  triggerClassName?: string;
}) {
  const { t } = useI18n();
  const sortLabel = t(
    value === 'lastUserPromptAt'
      ? 'sidebar.sortQuestion'
      : value === 'recencyAt'
        ? 'sidebar.recentSessions'
        : value === 'createdAt'
          ? 'sidebar.sortCreated'
          : 'sidebar.sortActivity',
  );
  const groupLabel = t(
    groupValue === 'activityDate'
      ? 'sidebar.groupActivityDate'
      : 'sidebar.groupWorkspace',
  );
  const selectedWorkspaceCwd = workspaceValue.startsWith('workspace:')
    ? workspaceValue.slice('workspace:'.length)
    : undefined;
  const selectedManagedWorkspaceId =
    managedWorkspaceIdFromFilter(workspaceValue);
  const selectedWorkspace = workspaces.find(
    (workspace) => workspace.cwd === selectedWorkspaceCwd,
  );
  const selectedManagedWorkspace =
    selectedManagedWorkspaceId !== undefined
      ? managedWorkspaces.find(
          (workspace) => workspace.workspaceId === selectedManagedWorkspaceId,
        )
      : undefined;
  const currentWorkspaceLabel =
    workspaceValue === 'all'
      ? t('sidebar.filterAll')
      : workspaceValue === 'standalone'
        ? t('sidebar.noWorkspace')
        : selectedManagedWorkspaceId !== undefined
          ? (selectedManagedWorkspace?.label ?? selectedManagedWorkspaceId)
          : selectedWorkspace
            ? selectedWorkspace.kind === 'live'
              ? t('sidebar.liveSessions')
              : workspaceLabel(selectedWorkspace)
            : (selectedWorkspaceCwd ?? t('sidebar.filterAll'));

  const currentStatusLabel = statusFilterLabel(
    onStatusFilterChange ? statusFilter : 'all',
    t,
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={triggerClassName}
          aria-label={t('sidebar.sessionDisplay')}
          title={t('sidebar.sessionDisplay')}
          data-status-filter-active={
            onStatusFilterChange && statusFilter !== 'all'
              ? statusFilter
              : undefined
          }
        >
          <ListFilterIcon size={18} strokeWidth={1.5} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {groupEnabled && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span>{t('sidebar.groupBy')}</span>
                <span className="ms-auto min-w-0 truncate text-muted-foreground">
                  {groupLabel}
                </span>
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-48">
              <DropdownMenuRadioGroup
                value={groupValue}
                onValueChange={(next) => {
                  if (next === 'workspace' || next === 'activityDate')
                    onGroupChange(next);
                }}
              >
                <DropdownMenuRadioItem value="workspace">
                  {t('sidebar.groupWorkspace')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="activityDate">
                  {t('sidebar.groupActivityDate')}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {sortEnabled && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span>{t('sidebar.sortBy')}</span>
                <span className="ms-auto min-w-0 truncate text-muted-foreground">
                  {sortLabel}
                </span>
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-48">
              <DropdownMenuRadioGroup
                value={value}
                onValueChange={(next) => {
                  if (
                    next === 'updatedAt' ||
                    next === 'lastUserPromptAt' ||
                    next === 'createdAt' ||
                    next === 'recencyAt'
                  )
                    onChange(next);
                }}
              >
                {recencyEnabled && (
                  <DropdownMenuRadioItem value="recencyAt">
                    {t('sidebar.recentSessions')}
                  </DropdownMenuRadioItem>
                )}
                <DropdownMenuRadioItem value="updatedAt">
                  {t('sidebar.sortActivity')}
                </DropdownMenuRadioItem>
                {createdAtEnabled && (
                  <DropdownMenuRadioItem value="createdAt">
                    {t('sidebar.sortCreated')}
                  </DropdownMenuRadioItem>
                )}
                {questionEnabled && (
                  <DropdownMenuRadioItem value="lastUserPromptAt">
                    {t('sidebar.sortQuestion')}
                  </DropdownMenuRadioItem>
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span>{t('sidebar.workspaceFilter')}</span>
              <span
                className="ms-auto min-w-0 truncate text-muted-foreground"
                title={currentWorkspaceLabel}
              >
                {currentWorkspaceLabel}
              </span>
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={workspaceValue}
              onValueChange={(next) => {
                if (
                  next === 'all' ||
                  next === 'standalone' ||
                  next.startsWith('workspace:') ||
                  next.startsWith(MANAGED_WORKSPACE_FILTER_PREFIX)
                )
                  onWorkspaceChange(next as WorkspaceFilter);
              }}
            >
              <DropdownMenuRadioItem value="all">
                {t('sidebar.filterAll')}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="standalone">
                {t('sidebar.noWorkspace')}
              </DropdownMenuRadioItem>
              {workspaces.length > 0 && <DropdownMenuSeparator />}
              {workspaces.map((workspace) => {
                const label =
                  workspace.kind === 'live'
                    ? t('sidebar.liveSessions')
                    : workspaceLabel(workspace);
                return (
                  <DropdownMenuRadioItem
                    key={workspace.id}
                    value={`workspace:${workspace.cwd}`}
                  >
                    <span className="min-w-0 truncate" title={label}>
                      {label}
                    </span>
                  </DropdownMenuRadioItem>
                );
              })}
              {managedWorkspaces.length > 0 && <DropdownMenuSeparator />}
              {managedWorkspaces.map((workspace) => (
                <DropdownMenuRadioItem
                  key={`managed:${workspace.workspaceId}`}
                  value={toManagedWorkspaceFilterValue(workspace.workspaceId)}
                >
                  <span className="min-w-0 truncate" title={workspace.label}>
                    {workspace.label}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {onStatusFilterChange && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-web-shell-status-filter-trigger="">
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span>{t('sessionsOverview.statusColumn')}</span>
                <span className="ms-auto min-w-0 truncate text-muted-foreground">
                  {currentStatusLabel}
                </span>
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              className="w-56"
              data-web-shell-status-filter-menu=""
            >
              <DropdownMenuRadioGroup
                value={statusFilter}
                onValueChange={(next) =>
                  onStatusFilterChange(next as SessionStatusFilter)
                }
              >
                <DropdownMenuRadioItem value="all">
                  {t('sidebar.filterAll')}
                </DropdownMenuRadioItem>
                <DropdownMenuSeparator />
                {SIDEBAR_STATUS_FILTER_ORDER.map(
                  (kind: SidebarSessionStatusKind) => (
                    <DropdownMenuRadioItem
                      key={kind}
                      value={kind}
                      data-web-shell-status-filter-option={kind}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                          <SessionStatusIcon kind={kind} decorative />
                        </span>
                        <span className="min-w-0 truncate">
                          {statusFilterLabel(kind, t)}
                        </span>
                        {statusCounts && (
                          <span className="ms-auto tabular-nums text-muted-foreground">
                            {statusCounts[kind] ?? 0}
                          </span>
                        )}
                      </span>
                    </DropdownMenuRadioItem>
                  ),
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span>{t('sidebar.rowLayout')}</span>
              <span className="ms-auto truncate text-muted-foreground">
                {t(detailed ? 'sidebar.detailedRows' : 'sidebar.compactRows')}
              </span>
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={detailed ? 'detailed' : 'compact'}
              onValueChange={(next) => onDetailedChange(next === 'detailed')}
            >
              <DropdownMenuRadioItem value="compact">
                {t('sidebar.compactRows')}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="detailed">
                {t('sidebar.detailedRows')}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            onDetailedChange(false);
            onGroupChange('workspace');
            onWorkspaceChange('all');
            onChange(recencyEnabled ? 'recencyAt' : 'updatedAt');
            onStatusFilterChange?.('all');
          }}
        >
          {t('sidebar.restoreDefaults')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
