import type { ReactNode } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  ArchivedSessionsLayout,
  type ArchivedEmptyState,
  type ArchivedWorkspaceGroup as SharedArchivedWorkspaceGroup,
  type ArchivedWorkspaceOption,
} from '../../sidebar-core/ArchivedSessionsLayout';
import type {
  ArchivedConversationType,
  ArchivedSessionSort,
} from './archived-session-sort';

export type {
  ArchivedEmptyState,
  ArchivedWorkspaceOption,
} from '../../sidebar-core/ArchivedSessionsLayout';

export interface ArchivedTypeOption {
  value: ArchivedConversationType;
  label: string;
}

export interface ArchivedSortOption {
  value: ArchivedSessionSort;
  label: string;
}

export type ArchivedWorkspaceGroup =
  SharedArchivedWorkspaceGroup<DaemonSessionSummary>;

interface ArchivedSessionsPanelProps {
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  typeFilter: ArchivedConversationType;
  onTypeFilterChange: (value: ArchivedConversationType) => void;
  typeOptions: ArchivedTypeOption[];
  sortBy: ArchivedSessionSort;
  onSortByChange: (value: ArchivedSessionSort) => void;
  sortOptions: ArchivedSortOption[];
  workspaceFilter: string;
  onWorkspaceFilterChange: (value: string) => void;
  workspaceOptions: ArchivedWorkspaceOption[];
  showWorkspaceFilter: boolean;
  workspaceGroups: ArchivedWorkspaceGroup[];
  renderSession: (session: DaemonSessionSummary) => ReactNode;
  onLoadMoreWorkspace: (cwd: string) => void;
  managedContent?: ReactNode;
  standaloneContent?: ReactNode;
  showPaginationSortHint: boolean;
  emptyState: ArchivedEmptyState;
  showFooterRetry: boolean;
  onRetry: () => void;
  onClearFilters: () => void;
  onShowAllWorkspaces: () => void;
  formatGroupCount: (count: number, hasMore: boolean) => string;
}

/**
 * Daemon-facing adapter over the shared archived layout. It keeps the daemon
 * filter unions and session summary type at this boundary and casts the
 * layout's string filter callbacks back to them, so the shared component stays
 * free of any backend SDK import.
 */
export function ArchivedSessionsPanel({
  onTypeFilterChange,
  onSortByChange,
  ...rest
}: ArchivedSessionsPanelProps) {
  return (
    <ArchivedSessionsLayout<DaemonSessionSummary>
      {...rest}
      onTypeFilterChange={(value) =>
        onTypeFilterChange(value as ArchivedConversationType)
      }
      onSortByChange={(value) => onSortByChange(value as ArchivedSessionSort)}
    />
  );
}
