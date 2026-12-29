import { ListFilterIcon } from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { workspaceLabel } from '../../utils/workspace';

export type {
  SessionGroupBy,
  SessionSort,
  WorkspaceFilter,
} from './session-display-options';
import { restoreSessionDisplayDefaults } from './session-display-options';
import type {
  SessionGroupBy,
  SessionSort,
  WorkspaceFilter,
} from './session-display-options';
import { SessionSortSheet } from './SessionSortSheet';
import {
  MANAGED_WORKSPACE_FILTER_PREFIX,
  isManagedWorkspaceFilter,
  managedWorkspaceIdFromFilter,
  toManagedWorkspaceFilterValue,
  type ManagedSidebarWorkspaceOption,
} from '../managed/managed-sidebar-bridge';
import { WorkspaceExecutionPill } from '../managed/compute-nodes/PersonalWorkerWorkspaceBadge';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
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

export {
  SESSION_FOLD_WORKING_STORAGE_KEY,
  readFoldWorkingSessions,
  sessionSortStamp,
  writeFoldWorkingSessions,
} from './session-display-options';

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

export function SessionSortMenu({
  detailed,
  onDetailedChange,
  foldWorking = false,
  onFoldWorkingChange,
  value,
  onChange,
  workspaceValue,
  allowStandalone = true,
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
  touchFriendly = false,
  triggerClassName = 'rounded-lg p-2 hover:bg-accent',
}: {
  detailed: boolean;
  onDetailedChange: (next: boolean) => void;
  foldWorking?: boolean;
  onFoldWorkingChange?: (next: boolean) => void;
  value: SessionSort;
  onChange: (value: SessionSort) => void;
  workspaceValue: WorkspaceFilter;
  allowStandalone?: boolean;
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
  touchFriendly?: boolean;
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

  if (touchFriendly) {
    return (
      <SessionSortSheet
        value={value}
        onChange={onChange}
        workspaceValue={workspaceValue}
        onWorkspaceChange={onWorkspaceChange}
        groupValue={groupValue}
        onGroupChange={onGroupChange}
        groupEnabled={groupEnabled}
        workspaces={workspaces}
        managedWorkspaces={managedWorkspaces}
        sortEnabled={sortEnabled}
        recencyEnabled={recencyEnabled}
        questionEnabled={questionEnabled}
        createdAtEnabled={createdAtEnabled}
        detailed={detailed}
        onDetailedChange={onDetailedChange}
        foldWorking={foldWorking}
        onFoldWorkingChange={onFoldWorkingChange}
        currentWorkspaceLabel={currentWorkspaceLabel}
        triggerClassName={triggerClassName}
      />
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={triggerClassName}
          aria-label={t('sidebar.sessionDisplay')}
          title={t('sidebar.sessionDisplay')}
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
              {allowStandalone && (
                <DropdownMenuRadioItem value="standalone">
                  {t('sidebar.noWorkspace')}
                </DropdownMenuRadioItem>
              )}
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
                  title={workspace.title ?? workspace.label}
                  data-workspace-execution={
                    workspace.remoteWorker
                      ? 'remote-worker'
                      : workspace.executionLabel
                        ? 'local'
                        : undefined
                  }
                >
                  <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                    <span className="min-w-0 truncate">{workspace.label}</span>
                    {workspace.executionLabel && (
                      <WorkspaceExecutionPill
                        remote={Boolean(workspace.remoteWorker)}
                      >
                        {workspace.executionLabel}
                      </WorkspaceExecutionPill>
                    )}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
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
        {onFoldWorkingChange && (
          <DropdownMenuCheckboxItem
            checked={foldWorking}
            onCheckedChange={(checked) => onFoldWorkingChange(checked === true)}
          >
            {t('sidebar.foldWorking')}
          </DropdownMenuCheckboxItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() =>
            restoreSessionDisplayDefaults({
              onGroupChange,
              onWorkspaceChange,
              onChange,
              onDetailedChange,
              onFoldWorkingChange,
              recencyEnabled,
            })
          }
        >
          {t('sidebar.restoreDefaults')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
