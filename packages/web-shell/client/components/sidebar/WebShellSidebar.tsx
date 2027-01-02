import { DaemonStatusFooterButton } from './DaemonHealthIndicator';
import { FontSizeQuickSwitcher } from '../../typography/FontSizeQuickSwitcher';
import { sameWorkspacePath } from '../dialogs/worktree-cleanup/worktree-ownership-scope';
import {
  SessionSortMenu,
  readSessionGroupBy,
  readSessionSort,
  resolveSessionSortState,
  sessionSortStamp,
  readWorkspaceFilter,
  writeSessionGroupBy,
  writeSessionSort,
  writeWorkspaceFilter,
  type SessionGroupBy,
  type SessionSort,
  type SessionView,
  type WorkspaceFilter,
} from './SessionSortMenu';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import { useSidebarReadingAnchor } from './useSidebarReadingAnchor';
import { useSidebarSessionDrag } from './useSidebarSessionDrag';
import {
  classifySessionBackgroundState,
  getSidebarBackgroundTagVariant,
} from '../../utils/session-background-status';
import { SessionBackgroundTag } from './SessionBackgroundTag';
import { SessionRetargetShortcut } from './SessionRetargetShortcut';
import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  useActions,
  useChannels,
  useConnection,
  useStreamingState,
  useWorkspace,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonSessionGroup,
  type DaemonSessionGroupColor,
  type DaemonSessionGroupHexColor,
  type DaemonSessionGroupPresetColor,
  type DaemonSessionSummary,
  type DaemonStatusReportIssue,
  type DaemonStatusReportLevel,
  type DaemonWorkspaceCapability,
  type SessionMetadataResult,
} from '@qwen-code/sdk/daemon';
import type { ManagedArchivedSessionsStatus } from '../managed/ManagedArchivedSessions';
import {
  getSidebarRemovedWorktree,
  SidebarWorktreeSleepStatus,
} from './WebShellSidebarWorktreeSleep';
import {
  appendManagedArchivedWorkspaceOptions,
  isManagedWorkspaceFilter,
  managedSidebarMixed,
  managedWorkspaceIdFromFilter,
  shouldHideManagedWorkspaces,
  shouldResetArchivedWorkspaceFilter,
  useManagedSidebarHostSync,
  type ManagedSidebarHostFilters,
  type ManagedSidebarSnapshot,
} from '../managed/managed-sidebar-bridge';
import {
  ListChecksIcon,
  XIcon,
  BellIcon,
  InboxIcon,
  BlocksIcon,
  BotIcon,
  TargetIcon,
  WorkflowIcon,
  FolderKanbanIcon,
  ActivityIcon,
  CalendarClockIcon,
  GitPullRequestIcon,
  ListChevronsDownUpIcon,
  ListChevronsUpDownIcon,
  LayoutGridIcon,
  PanelsTopLeftIcon,
  LoaderCircleIcon,
  ListTodoIcon,
  MessageCircleIcon,
  EllipsisVerticalIcon,
  ArchiveIcon,
  DownloadIcon,
  FolderSymlinkIcon,
  GitBranchIcon,
  PencilIcon,
  PinIcon,
  Trash2Icon,
  PlusIcon,
  AudioLinesIcon,
  MessagesSquareIcon,
  SearchIcon,
  SquarePenIcon,
} from 'lucide-react';
import type {
  DaemonDiskSpaceSnapshot,
  DaemonFastModelDiagnostic,
  DaemonHostMemorySnapshot,
} from '../../daemon/index.js';
import type { DaemonLoadAdmissionSnapshot } from './daemon-resource-headroom';
import {
  resolveSidebarResourceSummary,
  SidebarHealthStrips,
} from './SidebarHealthStrips';
import { useWorkspaceSessionPages } from './use-workspace-session-pages';
import { SidebarSessionSurface } from './SidebarSessionSurface';
import { useSidebarActionQueue } from './use-sidebar-action-queue';
import { type WebShellTheme } from '../../themeContext';
import { useI18n } from '../../i18n';
import { LanguageSwitcher } from '../LanguageSwitcher';
import {
  runNavigationWithGuard,
  runNavigationWithGuardAsync,
} from '../../unsaved-navigation-guard';
import { useWebShellNavigation } from '../../navigation';
import { resolveLiveSessionWorkspaceCwd } from '../../daemon/session/session-context';
import {
  buildSessionLink,
  type SessionUrlTarget,
} from '../../utils/navigationUrl';
import { requestToast } from '../ToastHost';
import { SessionActionMenuItems } from './SessionActionMenuItems';
import {
  hasAnyLiveManagedWorktree,
  hasLiveManagedWorktree,
} from './session-delete-worktree-hint';
import { DeleteSessionChildrenSection } from './DeleteSessionChildrenSection';
import {
  appendLegacyBulkDeleteChildren,
  executeSidebarBulkDeleteBatches,
  executeSidebarSingleDelete,
  mergeKnownDeleteSessions,
  useSidebarDeleteChildren,
} from './session-delete-descendants';
import { worktreesFeature, worktreesMenu } from './workspace-worktrees';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import { McpAppGeneratedUiOwnerContext } from '../../mcpAppHostContext';
import { Input } from '../ui/input';
import { Button } from '../ui/button';
import { Empty, EmptyMedia, EmptyDescription } from '../ui/empty';
import { Tabs, TabsList, TabsTrigger } from '../ui/tabs';
import { Field, FieldGroup, FieldLabel } from '../ui/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import {
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  buildForkToManagedAction,
  DEFAULT_INLINE_ACTION_ITEMS,
  DEFAULT_SESSION_ACTION_ITEMS,
  type ForkToManagedSessionTarget,
  type WebShellSidebarSessionActionsOptions,
  type WebShellSidebarSessionInlineActionItem,
} from './session-action-items';
import {
  SESSION_MENU_PORTAL_STYLE,
  SessionMenu,
  SessionMenuContent,
} from './SessionMenu';
import { useBranchSessionAction } from './use-branch-session-action';
import { formatDateTime } from '../../utils/formatDateTime';
import { relativeTimeLabels } from '../../utils/formatRelativeTime';
import {
  BindSessionPrDialog,
  SESSION_PR_UNBIND_FEATURE,
  useSessionPrBindController,
} from '../dialogs/BindSessionPrDialog';
import { MoveSessionDialog } from '../dialogs/MoveSessionDialog';
import { getMoveTargetsForSession } from '../../utils/session-move-targets';
import {
  executeSidebarSingleMove,
  useSidebarBulkMove,
} from './use-sidebar-bulk-move';
import { usePortableSessions } from './usePortableSessions';
import { DialogShell } from '../dialogs/DialogShell';
import {
  resolveWorkspaceRemovalMenuAction,
  useWorkspaceRemoval,
} from '../workspaces/useWorkspaceRemoval';
import { useWorkspaceTrustGrant } from '../workspaces/use-workspace-trust-grant';
import {
  OtherHostProjects,
  WorkspaceHostHeading,
} from '../workspaces/WorkspaceHostProjects';
import { useFanoutOrigins } from '../../config/host-fanout';
import { WorkspaceRemovalDialog } from '../workspaces/WorkspaceRemovalDialog';
import { WorkspaceSection, isAbsolutePath } from './WorkspaceSection';
import { WorkspaceSessionsSkeleton } from './WorkspaceSessionsSkeleton';
import * as priority from './sidebar-workspace-priority';
import { usePrimaryPinnedCatalog } from './use-primary-pinned-catalog';
import { usePrimaryTreeEditingId } from './usePrimaryTreeEditingId';
import { useRowMenuAnchor } from './useRowMenuAnchor';
import {
  ACTIVE_SESSION_POLL_INTERVAL_MS,
  IDLE_SESSION_POLL_INTERVAL_MS,
  useSidebarSecondaryCatalogs,
} from './use-sidebar-secondary-catalogs';
import {
  resolveSessionTreePreview,
  type SessionTreeRenderOptions,
} from './sessionTree';
import {
  SessionTreeToggleButton,
  renderSessionTreeRows,
  buildSessionTreeSection,
  resolveParentNavigationWorkspaceFacts,
  useParentSessionDetails,
  isPermanentlyMissingSessionError,
  useSessionStackDetails,
  useSidebarSessionTree,
} from './SessionTreeControls';
import type { SessionStackInfo } from './session-stack';
import type { ManagedWorkspaceImportSidebarActions } from '../managed/useLocalWorkspaceManagedImport';
import { deriveSidebarStacks } from './session-stack-map';
import { WorkspaceMenu, type WorkspaceMenuActions } from './WorkspaceMenu';
import { useWorkspaceDragReorder } from '../../sidebar-core/use-workspace-drag-reorder';
import {
  moveOrderKey,
  reorderOrderKeys,
} from '../../sidebar-core/workspace-order-utils';
import {
  moveWorkspace,
  orderWorkspaces,
  reorderWorkspace,
} from './workspaceOrder';
import { useWorkspaceOrder } from './useWorkspaceOrder';
import {
  localWorkspaceOrderKey,
  managedWorkspaceOrderKey,
  ManagedWorkspaceSlot,
  mixedWorkspaceView,
  workspaceMoveActions,
} from './MixedWorkspaceList';
import { useMixedWorkspaceOrder } from './use-mixed-workspace-order';
import {
  ManagedWorkspaceHost,
  ManagedWorkspaceImportButton,
} from './ManagedWorkspaceSidebar';
import { WorkspaceRenameDialog } from './WorkspaceRenameDialog';
import {
  DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
  resolveWorkspaceManagementTargets,
  summarizeSessions,
  type WorkspaceManagementTarget,
  type WorkspaceMenuManagementTarget,
  type WorkspaceOverviewItem,
} from './workspaceOverviewModel';
import { writeClipboardText } from '../../utils/clipboard';
import { isDesktopShell, isExternalOpenUrl } from '../../utils/externalOpen';
import {
  resolveDefaultFooterItems,
  type WebShellSidebarFooterItem,
} from './footerDefaults';
import {
  resolveHostSessionPrWorkspaceScope,
  useHostSessionPrRefreshFactory,
  type SessionPrWorkspaceScope,
} from './session-pr-refresh';
import { useSessionPrActionsFactory } from './session-pr-actions';
import {
  getDaemonBaseUrl,
  isLocalDaemon,
  isPageOriginDaemon,
} from '../../config/daemon';
import { sessionMatchesSource as matchesSessionSource } from './sessionSearch';
import { SessionSearchDialog } from './SessionSearchDialog';
import { gate, navInfo, useSidebarPalette } from './command-palette-app-wiring';
import { useLivePresence } from '../../live/live-presence';
import {
  selectEventInboxWorkspaceCwds,
  useEventInboxBadgeAttentionCount,
} from '../event-inbox/event-inbox-attention';
import { buildEventInboxNavEntry } from '../event-inbox/event-inbox-nav-entry';
import { useStandaloneAttentionSessions } from '../event-inbox/use-standalone-attention-sessions';
import {
  SessionPrBadge,
  PrConsoleOpenerContext,
  describeSessionWatch,
  orderSessionPrsForDisplay,
  usePrConsoleOpener,
  type OpenPrConsoleHandler,
} from '../SessionPrBadge';
import {
  isAutofixWatchStateReady,
  useAutofixPrOptional,
} from '../autofixPr/AutofixPrContext';
import {
  nonEmptyCwd,
  resolveSessionAutofixPrAction,
  summarizeAutofixPrWatches,
} from '../../utils/autofixPrWatches';
import { hasVisibleGoal } from '../../utils/goalGate';
import { SessionGoalMarker } from '../SessionGoalMarker';
import {
  hasWorkspaceExpansionPreference,
  migrateWorkspaceExpansionPreference,
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import {
  BulkDeleteReview,
  snapshotBulkDelete,
  type BulkDeleteCandidate,
} from './bulk-delete/BulkDeleteReview';
import { SessionGroupSection } from './SessionGroupSection';
import {
  groupedScheduledTaskWaiting,
  scheduledTaskGroupHeader,
} from './ScheduledTaskGroupHeader';
import { SessionList } from './SessionList';
import {
  SelectableSessionRow,
  SelectionContext,
  treeRowFocusHandlers,
} from './SelectableSessionRow';
import { SessionRenameEditor } from './SessionRenameEditor';
import { SessionRowMeta, hasMobileSecondaryMeta } from './SessionRowMeta';
import { useSidebarSessionTitleSuggester } from './sessionTitleSuggestion';
import { SidebarHoverSuppressionContext } from './sidebar-hover-suppression';
import {
  SessionDetailsContent,
  SessionDetailsTooltip,
} from './SessionDetailsTooltip';
import { SessionStatusIcon, deriveSidebarRowStatus } from './SessionStatusIcon';
import {
  isNarrowSidebarColumn,
  isUltraNarrowSidebarHost,
} from './mobile-sidebar-layout';
import {
  SIDEBAR_FOOTER_COMPACT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_RAIL_WIDTH,
  getSidebarMaxWidth,
} from '../../sidebar-core/sidebarWidth';
import { useSidebarResize } from '../../sidebar-core/useSidebarResize';
import { SidebarShell } from '../../sidebar-core/SidebarShell';
import {
  SidebarRail,
  SidebarPrimaryNav,
  SidebarNavigationSheet,
} from '../../sidebar-core/SidebarRail';
import { FooterViewActions } from './FooterViewActions';
import { DaemonResourcePills } from './DaemonResourcePills';
import {
  resolveSidebarSlot,
  type WebShellSidebarFooterSlots,
} from '../../sidebar-core/footer-slots';
import { SidebarFooter } from '../../sidebar-core/SidebarFooter';
import { SidebarHeader } from '../../sidebar-core/SidebarHeader';
import { SidebarCollapseButton } from '../../sidebar-core/SidebarCollapseButton';
import { SidebarNewTaskButton } from '../../sidebar-core/SidebarNewTaskButton';
import type { SidebarNavEntry } from '../../sidebar-core/contract';
import { groupSessionsByChannelType } from './channelSessionGroups';
import {
  isPrimaryCollapsedSectionId,
  isSessionSectionExpanded,
  readCollapsedSessionSectionIds,
  replaceOwnedCollapsedSessionSectionIds,
  toggleSessionSectionId,
} from './collapsedSessionSections';
import { measureSessionTitleScroll } from './sessionTitleScroll';
import { SessionTitle } from '../../sidebar-core/SessionRow';
import {
  SessionActionsSlot,
  SessionMenuTrigger,
} from '../../sidebar-core/SessionActions';
import {
  getScheduledTaskRunTitle,
  isScheduledTaskSession,
  withScheduledTaskRoots,
} from './scheduled-task-session-groups';
import { SESSION_GROUP_COLORS } from './sessionColorGroups';
import {
  buildSessionSections,
  collectSessionSectionIds,
  type SessionSection,
} from './sidebar-session-sections';
import {
  SESSION_ARCHIVE_BATCH_SIZE,
  SESSION_LIST_PAGE_SIZE,
  SESSION_LIVE_STATE_BATCH_FEATURE,
  SESSION_ORGANIZATION_FEATURE,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
  isSplitViewSessionSource,
} from '../../constants/sessions';
import {
  LivePendingRow,
  useWorkspaceCreations,
  type SidebarCreations,
} from './PendingSessions';
import styles from './WebShellSidebar.module.css';
import {
  MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS,
  UpdateControl,
} from './UpdateControl';
import { hasManagedAppMarker } from '../../utils/managed-app-marker';
import {
  useSessionCatalogController,
  useSessionCatalogPolling,
  useSessionCatalogQueries,
  useWebShellSessions,
} from '../../session-catalog/session-catalog-hooks';
import {
  getSessionCatalogStore,
  markSessionCatalogDeleted,
  mergeWorkspacePageSessions,
  type SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import {
  markArchived,
  unmarkArchived,
  useTrustedWorkspaceCwds,
} from './sidebar-workspace-helpers';
import {
  hasLiveWork,
  sessionBlocksDelete,
} from '../../session-catalog/session-live-work';
import { StandaloneRecents } from './StandaloneRecents';
import { RecentSessions } from './RecentSessions';
import { useSessionVisits } from './session-visits';
import { ActivityDateSessions } from './ActivityDateSessions';
import { useSidebarWorkingFold } from './WebShellSidebarWorkingFold';
import {
  WebShellSidebarTopRowCollapse,
  isFooterCollapseShown,
} from './WebShellSidebarTopRowCollapse';
import { LocalFilesControl } from '../LocalFilesControl';
import { DesktopRelayControl } from '../DesktopRelayControl';
import {
  sshWorkspaceLabel,
  workspaceLabel,
  workspaceLabelForCwd,
} from '../../utils/workspace';
import {
  SessionActionSheet,
  type SessionActionSheetItem,
} from './SessionActionSheet';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import {
  invalidateSessionTitleHistoryCache,
  useSidebarSessionTitleHistoryLoader,
} from './sessionTitleHistory';
import {
  deriveStatus,
  gitStatusPhrases,
  hasComputedTreeSummary,
} from '../GitBranchIndicator';
import { useTouchSidebarActions } from './use-touch-sidebar-actions';
import { SessionRowContainer } from './SessionRowContainer';
import {
  ActivityView,
  useActivityOperations,
  readActivityPreferences,
  ACTIVITY_PREFERENCES_EVENT,
} from './ActivityView';
import {
  activityNeedsAttention,
  type ActivityEntry,
  isActivityEligible,
} from './activity-model';
import { activityKey, useActivityCatalog } from './use-activity-catalog';
import { SidebarSectionHeader } from './SidebarSectionHeader';
import { comparePinnedSectionSessions } from './pinned-session-order';
import { orderSessionFamilies } from './session-family-time';
import { useSidebarOrderFreeze } from './use-sidebar-order-freeze';
import {
  ArchivedSessionsPanel,
  type ArchivedEmptyState,
  type ArchivedSortOption,
  type ArchivedTypeOption,
  type ArchivedWorkspaceGroup,
  type ArchivedWorkspaceOption,
} from './ArchivedSessionsPanel';
import {
  ARCHIVED_TIMESTAMP_LABEL_KEYS,
  compareArchivedSessions,
  formatArchivedTimestamp,
  matchesArchivedSearch,
  readStoredArchivedSessionSort,
  resolveArchivedSessionTimestamp,
  resolveEffectiveArchivedSort,
  toServerArchivedSortBy,
  writeArchivedSessionSort,
  type ArchivedConversationType,
  type ArchivedSessionSort,
} from './archived-session-sort';

export { SIDEBAR_RAIL_WIDTH } from '../../sidebar-core/sidebarWidth';
const DIALOG_SESSION_LABEL_MAX_LENGTH = 96;
const GROUP_MENU_WIDTH = 240;
const GROUP_MENU_MARGIN = 8;
const CUSTOM_GROUP_COLOR_OPTION = '__custom__';
const DEFAULT_CUSTOM_GROUP_COLOR: DaemonSessionGroupHexColor = '#416ef5';
type SidebarSessionSource = 'default' | 'channel';

interface StandaloneSessionRowAdapter {
  busy: boolean;
  actionsBusy: boolean;
  isArchived: boolean;
  onOpen: () => void;
  onRename: () => void;
  onExport: () => void;
  onArchive?: () => void;
  onUnarchive?: () => void;
  onDelete: () => void;
}

interface ActionSheetTarget {
  session: DaemonSessionSummary;
  identity: string;
  standalone?: StandaloneSessionRowAdapter;
  recent?: boolean;
  ambiguousId?: boolean;
  workspaceLabel?: string;
  childSessionCount?: number;
  stack?: SessionStackInfo;
  returnFocusEl?: HTMLElement | null;
}

function getSessionIdentity(
  sessionId: string,
  workspaceCwd: string | undefined,
): string {
  return `${workspaceCwd ?? ''}\0${sessionId}`;
}

/** A catalog page the pin overlay drop check reads; undefined while the
 * query is disabled or unloaded. */
type PinCatalogPage = DaemonSessionSummary[] | undefined;

/** A pin toggle applied optimistically before the daemon RPC settles. */
interface OptimisticPinEntry {
  /** Session snapshot captured at toggle time, for rendering the row. */
  session: DaemonSessionSummary;
  pinned: boolean;
  /** Pin timestamp assigned optimistically (present when pinning). */
  pinnedAt?: string;
  rpcSettled: boolean;
}

export type { WebShellSidebarFooterItem } from './footerDefaults';

export interface WebShellSidebarBranding {
  /** Replace the complete top branding row. */
  render?: () => ReactNode;
  /** Hide the branding row in the compact drawer. Defaults to false. */
  hideWhenCompact?: boolean;
}

export interface WebShellSidebarLockedWorkspace {
  /** Replace the locked workspace row content while preserving its built-in behavior. */
  render?: (
    workspace: DaemonWorkspaceCapability,
    state: { expanded: boolean },
  ) => ReactNode;
}

export type WebShellSidebarPrimaryNavItem =
  | 'newTask'
  | 'eventInbox'
  | 'agents'
  | 'plugins'
  | 'channels'
  | 'channelEvents'
  | 'live'
  | 'scheduledTasks'
  | 'prWatches'
  | 'workflows'
  | 'goals'
  | 'artifacts'
  | 'managed';

export interface WebShellSidebarCustomPageContext {
  /** Close the custom page and return to the chat view. */
  close: () => void;
  /** Whether the shell is currently rendered in compact layout. */
  compact: boolean;
}

export interface WebShellSidebarCustomItem {
  /** Stable unique identifier for this custom navigation entry. */
  id: string;
  /** Display label used for button text, tooltip, aria-label, and panel landmark. */
  label: string;
  /** Icon node rendered inside the sidebar entry. */
  icon: ReactNode;
  /**
   * Render custom full-pane content in the Web Shell main area while keeping
   * the left sidebar visible. Navigating to Home, a session, or another built-in
   * view leaves the custom page automatically.
   */
  renderContent?: (context: WebShellSidebarCustomPageContext) => ReactNode;
  /**
   * Optional shared panel mount key. When multiple custom items share the same
   * `panelKey`, switching between them preserves the mounted panel subtree
   * (such as an embedded iframe) instead of unmounting and remounting it.
   */
  panelKey?: string;
  /**
   * Optional click handler. Without `renderContent`, makes this an action or
   * host-managed navigation item. With `renderContent`, also called on selection.
   */
  onClick?: () => void;
  /**
   * Controlled active state for entries without `renderContent`.
   * Ignored when `renderContent` is provided (Web Shell manages active state).
   */
  active?: boolean;
  /** Disable interaction on this sidebar entry. */
  disabled?: boolean;
}

export const CUSTOM_SIDEBAR_PAGE_PREFIX = 'custom:';
export type CustomSidebarPageKey =
  `${typeof CUSTOM_SIDEBAR_PAGE_PREFIX}${string}`;

export function toCustomSidebarPageKey(id: string): CustomSidebarPageKey {
  return `${CUSTOM_SIDEBAR_PAGE_PREFIX}${id}`;
}

export function isCustomSidebarPageKey(
  value: string | null | undefined,
): value is CustomSidebarPageKey {
  return (
    typeof value === 'string' && value.startsWith(CUSTOM_SIDEBAR_PAGE_PREFIX)
  );
}

export function normalizeCustomSidebarItems(
  items?: readonly WebShellSidebarCustomItem[],
): readonly WebShellSidebarCustomItem[] {
  if (!items?.length) return [];
  const seen = new Set<string>();
  const result: WebShellSidebarCustomItem[] = [];
  for (const item of items) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id === item.id ? item : { ...item, id });
  }
  return result;
}

export interface WebShellSidebarPrimaryNavOptions {
  /** Built-in primary nav entries to show. Embedded hosts default to New session only. */
  items?: readonly WebShellSidebarPrimaryNavItem[];
  newTaskLabel?: string;
  newTaskIcon?: 'pen' | 'plus';
  /** Structured custom entries appended to the primary navigation rail/list. */
  customItems?: readonly WebShellSidebarCustomItem[];
  /** Additional custom content rendered after the built-in nav buttons. */
  render?: () => ReactNode;
}

export interface WebShellSidebarFooterOptions {
  /** Built-in footer entries to expose. Entries use the canonical footer order. */
  items?: readonly WebShellSidebarFooterItem[];
  /** Structured custom entries shown in the footer (or More menu in rail layout). */
  customItems?: readonly WebShellSidebarCustomItem[];
  /** Optional click handler overriding the built-in Settings action. */
  onOpenSettings?: () => void;
  /** Custom footer content, used as the fallback for `slots.above` in the expanded rail. */
  render?: () => ReactNode;
  slots?: WebShellSidebarFooterSlots;
}

export type {
  WebShellSidebarFooterSlots,
  WebShellSidebarSlotContent,
} from '../../sidebar-core/footer-slots';

// The footer defaults and their platform-aware resolver live in a helper module
// so this file stays under its size-ratchet ceiling; re-exported for callers
// that import them from the sidebar.
export {
  DEFAULT_FOOTER_ITEMS,
  resolveDefaultFooterItems,
} from './footerDefaults';

export const DEFAULT_PRIMARY_NAV_ITEMS: readonly WebShellSidebarPrimaryNavItem[] =
  [
    'newTask',
    'eventInbox',
    'agents',
    'plugins',
    'channels',
    'live',
    'scheduledTasks',
    'prWatches',
    'workflows',
    'goals',
    'artifacts',
    'managed',
  ];

export {
  DEFAULT_INLINE_ACTION_ITEMS,
  DEFAULT_SESSION_ACTION_ITEMS,
  type WebShellSidebarSessionActionItem,
  type WebShellSidebarSessionActionsOptions,
  type WebShellSidebarSessionInlineActionItem,
} from './session-action-items';

type GroupEditorMode = 'create' | 'edit';

interface GroupEditorState {
  mode: GroupEditorMode;
  group?: DaemonSessionGroup;
  targetSession?: DaemonSessionSummary;
  workspaceCwd?: string;
}

interface GroupMenuState {
  session: DaemonSessionSummary;
  top: number;
  left: number;
  parentMenu?: HTMLElement;
  returnFocus?: HTMLButtonElement;
}

type SessionWorkspaceScope = SessionPrWorkspaceScope;

export interface WebShellSidebarWorkspaceOverviewOptions {
  /**
   * Facet chips under an expanded workspace row. Defaults to every facet
   * except hooks.
   */
  items?: readonly WorkspaceOverviewItem[];
}

export type { WorkspaceManagementTarget, WorkspaceOverviewItem };

interface WebShellSidebarProps {
  collapsed: boolean;
  layout?: 'single' | 'rail';
  activePage?: string;
  containerWidth?: number;
  onOpenHome?: () => boolean | void;
  onCollapsedChange: (collapsed: boolean) => void;
  onOpenSettings: () => void;
  onOpenAgents?: (view?: 'agents' | 'squads' | 'runtime') => void;
  onOpenPlugins: () => void;
  onOpenChannels: () => void;
  /** Opens the cross-Channel event timeline; absent when the host does not
   * offer it. */
  onOpenChannelEvents?: () => void;
  onOpenEventInbox?: () => void;
  onOpenLive?: () => void;
  onLiveVoiceSlotChange?: (element: HTMLDivElement | null) => void;
  onOpenManagedSessions?: () => void;
  onOpenDaemonStatus: () => void;
  onOpenScheduledTasks: () => void;
  /** Opens the PR watches page; absent when the daemon does not list
   * `/autofix-pr` watches (`autofix_pr_watches`). */
  onOpenPrWatches?: () => void;
  onOpenWorkflows: () => void;
  onOpenGoals: () => void;
  /** Opens the workspace artifact library page; absent when the daemon does
   * not advertise `workspace_artifact_library`. */
  onOpenArtifacts?: () => void;
  onOpenSessions: () => void;
  /**
   * Whether to offer the Session Overview entry point. The table handles
   * narrow widths, so the entry point can be offered at every viewport size.
   */
  canOpenSessionsOverview?: boolean;
  /** Opens the Workspaces overview panel (table of registered workspaces). */
  onOpenWorkspacesOverview?: () => void;
  onOpenSplitView: () => void;
  onAddSessionToSplitView?: (sessionId: string) => void;
  onForkSessionToManaged?: (target: ForkToManagedSessionTarget) => void;
  splitSessionIds?: readonly string[];
  /** Whether to offer the in-window split view (large screens only). */
  canOpenSplitView?: boolean;
  onNewSession: (workspaceCwd?: string) => Promise<boolean> | boolean;
  /** Load-admission pause: while true the create entry points are disabled
   * and a warning strip explains the daemon overload. */
  overloadPaused?: boolean;
  overloadDetail?: string;
  onOverloadRefused?: () => void;
  /** Opens overload diagnostics when the user clicks the warning strip.
   * Defaults to `onOpenDaemonStatus`. */
  onInspectOverload?: () => void;
  /** Advisory daemon disk-space snapshot for the top-left warning strip. */
  diskSpace?: DaemonDiskSpaceSnapshot;
  /** Static fast-model diagnostic for the active workspace. */
  fastModelDiagnostic?: DaemonFastModelDiagnostic;
  /** Opens the fast-model picker when the user clicks the fast-model warning strip. */
  onOpenFastModelSettings?: () => void;
  /** Live daemon load-admission & host/cgroup memory snapshots for resource headroom. */
  loadAdmission?: DaemonLoadAdmissionSnapshot;
  hostMemory?: DaemonHostMemorySnapshot;
  /** Opt-in (`ui.sidebar.showResourceStrip`) pinned resource readings. */
  showResourceStrip?: boolean;
  /** Opens disk diagnostics when the user clicks the disk warning strip. */
  onInspectDiskSpace?: () => void;
  daemonHealthStatus?: DaemonStatusReportLevel;
  daemonIssueCount?: number;
  daemonIssues?: readonly DaemonStatusReportIssue[];
  onNewStandaloneSession?: () => Promise<boolean> | boolean;
  standaloneSessionsReloadToken?: number;
  onLoadSession: (
    sessionId: string,
    workspaceCwd?: string,
    artifactCount?: number,
    historyMode?: 'replace',
  ) => Promise<void> | void;
  onBranchSession?: (sessionId: string, workspaceCwd: string) => Promise<void>;
  /**
   * Opens a session listed by a fan-out host group (#13727): the caller
   * focuses that host in-app and loads the session there. When absent, the
   * groups fall back to full navigation via `openHostedWorkspace`.
   */
  onOpenHostSession?: (
    origin: string,
    sessionId: string,
    workspaceCwd?: string,
  ) => void;
  onSelectCurrentSession?: () => void;
  onSessionArchived?: (sessionId: string, workspaceCwd: string) => void;
  onSessionRenameConfirmed?: (
    workspaceCwd: string | undefined,
    sessionId: string,
    displayName: string,
  ) => void;
  /**
   * `attachedSessionId` is the session this client was attached to when the
   * delete was confirmed. The daemon publishes the terminal `session_closed`
   * frame before the delete request resolves, so the attachment is no longer
   * readable off the connection by the time this callback runs (#12619).
   */
  onSessionsDeleted?: (
    sessionIds: string[],
    meta?: { attachedSessionId?: string },
  ) => void;
  onError: (error: unknown, fallback: string) => void;
  /** Non-fatal warnings about an action that did commit; falls back to `onError`. */
  onWarning?: (message: string) => void;
  theme: WebShellTheme;
  onThemeChange: (theme: WebShellTheme) => void;
  mobileOpen?: boolean;
  onMobileClose?: () => void;
  /**
   * Phase 4: workspace cwd picked for the next new session (undefined =
   * primary). Only meaningful on multi-workspace daemons.
   */
  selectedWorkspaceCwd?: string;
  onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
  /**
   * Open the working-tree Changes dialog for a workspace. Forwarded to each
   * trusted workspace's hover details, where the branch row fires it from the
   * workspace's Git picker. Omit it and the row stays a plain-text summary.
   */
  onOpenGitDiff?: (workspaceCwd: string) => void;
  /** Commit entry for the same picker; the row still opens without it. */
  onOpenCommit?: (workspaceCwd: string) => void;
  onOpenGitPrs?: (workspaceCwd: string) => void;
  onOpenGitWorktrees?: (workspaceCwd: string) => void;
  onOpenPrConsole?: OpenPrConsoleHandler;
  /**
   * Opens the shared App-owned Add Workspace dialog. Omit this callback when
   * registration is unavailable; locked workspaces hide the action separately.
   */
  onOpenAddWorkspace?: () => void;
  /** Renders the workspace creation entry as a labeled header button. */
  newWorkspaceLabeled?: boolean;
  workspaces?: DaemonWorkspaceCapability[];
  lockedWorkspaceCwd?: string;
  lockedWorkspace?: WebShellSidebarLockedWorkspace;
  branding?: false | WebShellSidebarBranding;
  primaryNav?: WebShellSidebarPrimaryNavOptions;
  /** Replace daemon history with navigation owned by an external session provider. */
  sessionContent?: ReactNode;
  creations?: SidebarCreations;
  sessionHeader?: ReactNode;
  managedWorkspaces?: ReactNode;
  managedWorkspaceImport?: ManagedWorkspaceImportSidebarActions;
  managedSidebarSnapshot?: ManagedSidebarSnapshot;
  onManagedHostFiltersChange?: (filters: ManagedSidebarHostFilters) => void;
  canOpenSettings?: boolean;
  archivedSessionsTarget?: HTMLElement | null;
  managedArchivedSessions?: ManagedArchivedSessionsStatus & {
    content: ReactNode;
  };
  onSearchQueryChange?: (query: string) => void;
  /** Selection styling only; the attached session still owns its actions. */
  currentSessionActive?: boolean;
  /** Whether to show the Tasks/Channels session-source switch. Defaults to true. */
  showSessionSourceSwitch?: boolean;
  /** Show Live conversations and, in rail layout, the Live entry. Defaults to false. */
  showLive?: boolean;
  /** Whether to hide the "Workspaces" header row (with search and add workspace). Defaults to false (shown). */
  hideProjectHeader?: boolean;
  standaloneGroupLabel?: string | false;
  standaloneShowCount?: boolean;
  hideSessionActionControls?: boolean;
  showTopCollapseToggle?: boolean;
  /** Customize which action buttons appear on session rows. */
  sessionActions?: WebShellSidebarSessionActionsOptions;
  footer?: false | WebShellSidebarFooterOptions;
  /**
   * Session counts, full path and facet chips on workspace rows. Pass `false`
   * to keep the plain folder headers.
   */
  workspaceOverview?: false | WebShellSidebarWorkspaceOverviewOptions;
  /**
   * Open a management page (MCP, skills, extensions, channels, settings,
   * context, hooks) scoped to the clicked workspace.
   */
  onOpenWorkspaceManagement?: (
    target: WorkspaceManagementTarget,
    workspaceCwd: string,
  ) => void;
  /** Start a new session that works in an isolated git worktree. */
  onNewWorktreeSession?: (
    workspaceCwd?: string,
  ) => Promise<boolean> | boolean | void;
  projectFeaturesEnabled?: boolean;
  onLoadStandaloneSession?: (
    sessionId: string,
    displayName?: string,
  ) => Promise<void> | void;
  onStandaloneNotice?: (message: string) => void;
  onSelectCustomItem?: (item: WebShellSidebarCustomItem) => unknown;
  commandPalette?: Parameters<typeof useSidebarPalette>[0];
}

function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function getWorkspaceName(workspaceCwd: string | undefined): string {
  if (!workspaceCwd) return '';
  const parts = workspaceCwd.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? workspaceCwd;
}

function getSessionLabel(
  session: DaemonSessionSummary,
  untitledLabel?: string,
): string {
  const displayName = session.displayName?.trim();
  return displayName || untitledLabel || session.sessionId.slice(0, 8);
}

function getCompactSessionLabel(session: DaemonSessionSummary): string {
  const normalized = getSessionLabel(session).replace(/\s+/g, ' ').trim();
  if (normalized.length <= DIALOG_SESSION_LABEL_MAX_LENGTH) {
    return normalized;
  }
  return `${normalized
    .slice(0, DIALOG_SESSION_LABEL_MAX_LENGTH - 3)
    .trimEnd()}...`;
}

function getSessionCreatedTime(session: DaemonSessionSummary): number {
  if (!session.createdAt) return 0;
  const time = Date.parse(session.createdAt);
  return Number.isFinite(time) ? time : 0;
}

function getDefaultGroupColor(
  colorOptions: DaemonSessionGroupPresetColor[],
): DaemonSessionGroupPresetColor {
  return colorOptions[0] ?? 'blue';
}

function normalizeHexColorInput(
  value: string,
): DaemonSessionGroupHexColor | undefined {
  const normalized = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(normalized)) {
    return normalized.toLowerCase() as DaemonSessionGroupHexColor;
  }
  return undefined;
}

function normalizeGroupColorInput(
  value: string,
  presets: readonly DaemonSessionGroupPresetColor[],
): DaemonSessionGroupColor | undefined {
  const normalized = value.trim();
  if (presets.includes(normalized as DaemonSessionGroupPresetColor)) {
    return normalized as DaemonSessionGroupPresetColor;
  }
  return normalizeHexColorInput(normalized);
}

function getGroupColorClass(
  color: DaemonSessionGroupColor,
): string | undefined {
  if (color.startsWith('#')) return styles.groupColorCustom;
  switch (color) {
    case 'red':
      return styles.groupColorRed;
    case 'orange':
      return styles.groupColorOrange;
    case 'yellow':
      return styles.groupColorYellow;
    case 'green':
      return styles.groupColorGreen;
    case 'blue':
      return styles.groupColorBlue;
    case 'purple':
      return styles.groupColorPurple;
  }
  return undefined;
}

function getGroupColorStyle(
  color: DaemonSessionGroupColor,
): CSSProperties | undefined {
  return color.startsWith('#') ? { backgroundColor: color } : undefined;
}

function IconNewChat() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function IconChevron({ expanded }: { expanded: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      {expanded ? <path d="m6 9 6 6 6-6" /> : <path d="m9 6 6 6-6 6" />}
    </svg>
  );
}

export function WebShellSidebar({
  collapsed,
  layout = 'single',
  activePage = 'home',
  containerWidth,
  onOpenHome,
  onCollapsedChange,
  onOpenSettings,
  canOpenSettings,
  onOpenAgents,
  onOpenPlugins,
  onOpenChannels,
  onOpenChannelEvents,
  onOpenEventInbox,
  onOpenLive,
  onLiveVoiceSlotChange,
  onOpenManagedSessions,
  onOpenDaemonStatus,
  onOpenScheduledTasks,
  onOpenPrWatches,
  onOpenWorkflows,
  onOpenGoals,
  onOpenArtifacts,
  onOpenSessions,
  canOpenSessionsOverview,
  onOpenWorkspacesOverview,
  onOpenSplitView,
  onAddSessionToSplitView,
  onForkSessionToManaged,
  splitSessionIds,
  canOpenSplitView,
  onNewSession,
  overloadPaused = false,
  overloadDetail,
  onOverloadRefused,
  onInspectOverload,
  diskSpace,
  fastModelDiagnostic,
  onOpenFastModelSettings,
  loadAdmission,
  hostMemory,
  showResourceStrip = false,
  onInspectDiskSpace,
  daemonHealthStatus,
  daemonIssueCount,
  daemonIssues,
  onNewStandaloneSession,
  standaloneSessionsReloadToken = 0,
  onLoadSession,
  onBranchSession,
  onOpenHostSession,
  onSelectCurrentSession,
  onSessionArchived,
  onSessionRenameConfirmed,
  onSessionsDeleted,
  onError,
  onWarning,
  theme,
  onThemeChange,
  mobileOpen,
  onMobileClose,
  selectedWorkspaceCwd,
  onSelectWorkspace,
  onOpenGitDiff,
  onOpenCommit,
  onOpenGitPrs,
  onOpenGitWorktrees,
  onOpenPrConsole,
  onOpenAddWorkspace,
  newWorkspaceLabeled,
  workspaces: providedWorkspaces,
  lockedWorkspaceCwd,
  lockedWorkspace: lockedWorkspaceOptions,
  branding,
  primaryNav: primaryNavOptions,
  sessionContent,
  creations,
  sessionHeader,
  managedWorkspaces,
  managedWorkspaceImport,
  managedSidebarSnapshot,
  onManagedHostFiltersChange,
  managedArchivedSessions,
  archivedSessionsTarget,
  onSearchQueryChange,
  currentSessionActive = true,
  showSessionSourceSwitch = true,
  showLive = false,
  hideProjectHeader,
  standaloneGroupLabel,
  standaloneShowCount = false,
  hideSessionActionControls = false,
  showTopCollapseToggle = false,
  sessionActions: sessionActionsOptions,
  footer,
  workspaceOverview,
  onOpenWorkspaceManagement,
  onNewWorktreeSession,
  projectFeaturesEnabled = true,
  onLoadStandaloneSession,
  onStandaloneNotice,
  onSelectCustomItem,
  commandPalette,
}: WebShellSidebarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [homePreviewOpen, setHomePreviewOpen] = useState(false);
  const homeTriggerRef = useRef<HTMLButtonElement>(null);
  const [updateSlot, setUpdateSlot] = useState<HTMLDivElement | null>(null);
  const [desktopRelaySlot, setDesktopRelaySlot] =
    useState<HTMLDivElement | null>(null);
  const [localFilesSlot, setLocalFilesSlot] = useState<HTMLDivElement | null>(
    null,
  );
  // The rail subtree owns the More popover; a layout change unmounts that
  // owner, so reset alongside mobileOpen/collapsed/activePage — or the rail
  // returns with a phantom menu the user never reopened.
  useEffect(() => {
    setMoreOpen(false);
    setHomePreviewOpen(false);
  }, [mobileOpen, collapsed, activePage, layout]);
  const railLayout = layout === 'rail';
  // Column-restoring entries (Home, Channels, Live) must leave the collapsed
  // state behind or a collapsed user's click appears to do nothing; full-page
  // entries keep the column hidden regardless, so they leave the persisted
  // collapse preference untouched. Only an actually collapsed rail restores:
  // the mobile drawer forces `collapsed` false, and writing the expansion
  // from there would silently clear the user's desktop collapse preference.
  const openNavigation = useCallback(
    (open: (() => unknown) | undefined, restoresColumn = false) => {
      runNavigationWithGuard(() => {
        const opened = open?.();
        if (opened === false) return;
        if (railLayout) {
          setMoreOpen(false);
          setHomePreviewOpen(false);
          if (restoresColumn && collapsed) onCollapsedChange(false);
        }
      });
    },
    [railLayout, collapsed, onCollapsedChange],
  );
  const handleLoadStandaloneSession = useMemo(
    () =>
      onLoadStandaloneSession
        ? (sessionId: string, displayName?: string) =>
            runNavigationWithGuardAsync(() => {
              setHomePreviewOpen(false);
              return onLoadStandaloneSession(sessionId, displayName);
            })
        : undefined,
    [onLoadStandaloneSession],
  );
  const { t, language } = useI18n();
  const connection = useConnection();
  const actions = useActions();
  const workspaceActions = useWorkspaceActions();
  const workspace = useWorkspace();
  const autofixPrCtx = useAutofixPrOptional();
  const prWatchSummary = useMemo(
    () =>
      autofixPrCtx ? summarizeAutofixPrWatches(autofixPrCtx.watchIndex) : null,
    [autofixPrCtx],
  );
  const generatedUiOwner = useContext(McpAppGeneratedUiOwnerContext);
  // Fixed per-origin rank for host groups (#13727): every connected host,
  // including the focused one, occupies its stable position regardless of
  // focus, so switching hosts never reshuffles the sidebar.
  const fanoutOrigins = useFanoutOrigins();
  const focusedHostOrigin = useMemo(
    () => workspace.baseUrl || window.location.origin,
    [workspace.baseUrl],
  );
  const rankedHostOrigins = useMemo(
    () => [...new Set([...fanoutOrigins, focusedHostOrigin])].sort(),
    [fanoutOrigins, focusedHostOrigin],
  );
  const rankOfHost = useCallback(
    (origin: string) => rankedHostOrigins.indexOf(origin) + 1,
    [rankedHostOrigins],
  );
  const livePresence = useLivePresence(workspace.client);
  const sessionCatalogController = useSessionCatalogController(
    workspace.client,
  );
  const footerItems = useMemo(
    () =>
      new Set(
        footer === false ? [] : (footer?.items ?? resolveDefaultFooterItems()),
      ),
    [footer],
  );
  const primaryNavItems = useMemo(
    () => new Set(primaryNavOptions?.items ?? DEFAULT_PRIMARY_NAV_ITEMS),
    [primaryNavOptions?.items],
  );
  const eventInboxNavigationEnabled =
    projectFeaturesEnabled &&
    primaryNavItems.has('eventInbox') &&
    Boolean(onOpenEventInbox);
  const primaryNavCustomItems = useMemo(
    () => normalizeCustomSidebarItems(primaryNavOptions?.customItems),
    [primaryNavOptions?.customItems],
  );
  const footerCustomItems = useMemo(
    () =>
      !footer || typeof footer !== 'object'
        ? []
        : normalizeCustomSidebarItems(footer.customItems).filter(
            (item) => !primaryNavCustomItems.some(({ id }) => id === item.id),
          ),
    [footer, primaryNavCustomItems],
  );
  const hasFooterRender = Boolean(
    footer && typeof footer === 'object' && footer.render,
  );
  const showsLanguageControl =
    footer !== false &&
    (footerItems.size > 0 || footerCustomItems.length > 0 || hasFooterRender) &&
    Boolean(commandPalette?.languageAction);
  const hasBaseMoreContent =
    footer !== false &&
    ([...footerItems].some(
      (item) => item !== 'collapse' && item !== 'settings',
    ) ||
      footerCustomItems.length > 0 ||
      showsLanguageControl);
  const showUpdate =
    footerItems.has('update') &&
    !isDesktopShell() &&
    connection.capabilities?.features?.includes('daemon_update');
  const hasScrollingPrimaryNav =
    (projectFeaturesEnabled &&
      (primaryNavItems.has('plugins') ||
        (primaryNavItems.has('agents') && Boolean(onOpenAgents)) ||
        primaryNavItems.has('channels') ||
        (primaryNavItems.has('channelEvents') &&
          Boolean(onOpenChannelEvents)) ||
        (primaryNavItems.has('eventInbox') && Boolean(onOpenEventInbox)) ||
        (showLive && primaryNavItems.has('live') && Boolean(onOpenLive)) ||
        primaryNavItems.has('scheduledTasks') ||
        (primaryNavItems.has('prWatches') && Boolean(onOpenPrWatches)) ||
        primaryNavItems.has('workflows') ||
        primaryNavItems.has('goals') ||
        (primaryNavItems.has('artifacts') && Boolean(onOpenArtifacts)))) ||
    (primaryNavItems.has('managed') && Boolean(onOpenManagedSessions)) ||
    primaryNavCustomItems.length > 0 ||
    Boolean(primaryNavOptions?.render);
  const sessionActionItems = useMemo(
    () => new Set(sessionActionsOptions?.items ?? DEFAULT_SESSION_ACTION_ITEMS),
    [sessionActionsOptions?.items],
  );
  const { isTouchActions, useActionSheet } = useTouchSidebarActions(
    Boolean(mobileOpen),
  );
  const [narrowViewport, setNarrowViewport] = useState(
    () => window.matchMedia('(max-width: 280px)').matches,
  );
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const isUltraNarrowHost = isUltraNarrowSidebarHost(
    containerWidth,
    narrowViewport,
  );
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    if (typeof window.matchMedia !== 'function') {
      return () => window.removeEventListener('resize', onResize);
    }
    const viewport = window.matchMedia('(max-width: 280px)');
    setNarrowViewport(viewport.matches);
    const onViewportChange = (event: MediaQueryListEvent) =>
      setNarrowViewport(event.matches);
    viewport.addEventListener('change', onViewportChange);
    return () => {
      window.removeEventListener('resize', onResize);
      viewport.removeEventListener('change', onViewportChange);
    };
  }, []);
  const inlineActionItems = useMemo(
    () =>
      new Set<WebShellSidebarSessionInlineActionItem>(
        isTouchActions
          ? []
          : (sessionActionsOptions?.inlineItems ?? DEFAULT_INLINE_ACTION_ITEMS),
      ),
    [isTouchActions, sessionActionsOptions?.inlineItems],
  );
  const shouldRenderBrand =
    branding !== false && !(mobileOpen && branding?.hideWhenCompact);
  const organizationEnabled = Boolean(
    sessionContent === undefined &&
      connection.capabilities?.features?.includes(SESSION_ORGANIZATION_FEATURE),
  );
  const sortHost = focusedHostOrigin.replace(/\/+$/, '');
  const [detailed, setDetailed] = useState(() => {
    try {
      return localStorage.getItem('web-shell:session-layout') === 'detailed';
    } catch {
      return false;
    }
  });
  const changeDetailed = (next: boolean) => {
    setDetailed(next);
    try {
      localStorage.setItem(
        'web-shell:session-layout',
        next ? 'detailed' : 'compact',
      );
    } catch {
      // Embedded hosts may disable storage.
    }
  };
  const [activityNow, setActivityNow] = useState(Date.now);
  useEffect(() => {
    if (!detailed) return;
    setActivityNow(Date.now());
    const timer = window.setInterval(() => setActivityNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [detailed]);
  const [sortPreference, setSortPreference] = useState(() => ({
    host: sortHost,
    value: readSessionSort(sortHost, 'recencyAt'),
  }));
  const {
    questionEnabled: questionSortSupported,
    recencyEnabled: recencySortSupported,
    createdAtEnabled,
    sortEnabled: sessionSortSupported,
    sessionSort,
    requestSort,
    recencySort,
    catalogSort,
  } = resolveSessionSortState(
    sortHost,
    connection.capabilities?.features,
    sortPreference.host === sortHost ? sortPreference.value : undefined,
  );
  const groupByParent =
    connection.capabilities?.features?.includes(
      'session_parent_activity_sort',
    ) === true;
  const changeSessionSort = (value: SessionSort) => {
    writeSessionSort(sortHost, value);
    setSortPreference({ host: sortHost, value });
  };
  const [groupByPreference, setGroupByPreference] = useState(() => ({
    host: sortHost,
    value: readSessionGroupBy(sortHost),
  }));
  const changeSessionGroupBy = (value: SessionGroupBy) => {
    writeSessionGroupBy(sortHost, value);
    setGroupByPreference({ host: sortHost, value });
  };
  const sourceMetadataEnabled = Boolean(
    connection.capabilities?.features?.includes('session_source_metadata'),
  );
  const channelNavigationEnabled =
    railLayout &&
    projectFeaturesEnabled &&
    showSessionSourceSwitch &&
    sourceMetadataEnabled &&
    primaryNavItems.has('channels');
  const channelView =
    channelNavigationEnabled && activePage === 'channels' && !homePreviewOpen;
  const channelEventsNavigationEnabled =
    projectFeaturesEnabled && primaryNavItems.has('channelEvents');
  const liveNavigationEnabled =
    railLayout &&
    projectFeaturesEnabled &&
    showLive &&
    primaryNavItems.has('live') &&
    Boolean(onOpenLive);
  const liveView =
    liveNavigationEnabled && activePage === 'live' && !homePreviewOpen;
  const sectionView = channelView || liveView;
  const phoneNav =
    railLayout &&
    Boolean(mobileOpen) &&
    (sectionView || shouldRenderBrand) &&
    (containerWidth ?? viewportWidth) <= 480;
  useEffect(() => setMoreOpen(false), [phoneNav]);
  const isNarrowSidebar = isNarrowSidebarColumn({
    containerWidth,
    viewportWidth,
    mobileOpen: Boolean(mobileOpen),
    railLayout: railLayout && !phoneNav,
    railWidth: SIDEBAR_RAIL_WIDTH,
    drawerMinWidth: SIDEBAR_MIN_WIDTH + (railLayout ? SIDEBAR_RAIL_WIDTH : 0),
    drawerMaxWidth: getSidebarMaxWidth(),
    narrowViewport,
  });
  const homeHidden =
    railLayout &&
    (collapsed || (activePage !== 'home' && !sectionView)) &&
    !mobileOpen;
  const homePreviewAvailable = homeHidden;
  // Whenever the Home column is not the visible status surface — the collapsed
  // strip, the rail with a full page open, or the Live section column (which
  // lists no project sessions) — the rail/collapsed icon carries the attention
  // dot, so secondary-workspace status queries must run in those cases, not
  // only when collapsed. The Channels section still lists sessions with their
  // status, so it does not count as hidden.
  const statusSurfaceHidden = collapsed || homeHidden || liveView;
  const navigationExpanded = !collapsed;
  const [storedSessionSource, setSessionSource] =
    useState<SidebarSessionSource>('default');
  const sessionSource = channelNavigationEnabled
    ? channelView
      ? 'channel'
      : 'default'
    : storedSessionSource;
  // Reset before commit so effects that key bookkeeping by the raw source
  // cannot observe a hidden switch with channel state and default catalogs.
  if (!showSessionSourceSwitch && storedSessionSource !== 'default') {
    setSessionSource('default');
  }
  const selectedSessionSource = sourceMetadataEnabled
    ? showSessionSourceSwitch
      ? sessionSource
      : 'default'
    : undefined;
  const daemonAvailable = useDaemonAvailability() === 'available';
  const archivedAtSortSupported = Boolean(
    connection.capabilities?.features?.includes('session_archived_at_sort'),
  );
  const createdAtSortSupported = Boolean(
    connection.capabilities?.features?.includes('session_created_at_sort'),
  );
  const [archivedSortPreference, setArchivedSortPreference] = useState(() => ({
    host: sortHost,
    value: readStoredArchivedSessionSort(sortHost),
  }));
  const storedArchivedSort =
    archivedSortPreference.host === sortHost
      ? archivedSortPreference.value
      : readStoredArchivedSessionSort(sortHost);
  const effectiveArchivedSort = resolveEffectiveArchivedSort(
    storedArchivedSort,
    { archivedAtSortSupported, questionSortSupported },
  );
  const changeArchivedSort = useCallback(
    (value: ArchivedSessionSort) => {
      writeArchivedSessionSort(sortHost, value);
      setArchivedSortPreference({ host: sortHost, value });
    },
    [sortHost],
  );
  const [archiveType, setArchiveType] =
    useState<ArchivedConversationType>('all');
  const [archivedSearchQuery, setArchivedSearchQuery] = useState('');
  const [archivedWorkspaceFilter, setArchivedWorkspaceFilter] =
    useState<string>('all');
  const [knownStandaloneArchivedCount, setKnownStandaloneArchivedCount] =
    useState(0);
  const hasArchivedSourceOptions =
    showSessionSourceSwitch && sourceMetadataEnabled;
  const hasArchivedOriginOptions = managedArchivedSessions !== undefined;
  const effectiveArchiveType: ArchivedConversationType =
    (!hasArchivedSourceOptions &&
      (archiveType === 'tasks' || archiveType === 'channels')) ||
    (!hasArchivedOriginOptions &&
      (archiveType === 'local' || archiveType === 'cloud'))
      ? 'all'
      : archiveType;
  const archiveSourceType: SidebarSessionSource | undefined =
    sourceMetadataEnabled
      ? showSessionSourceSwitch
        ? effectiveArchiveType === 'tasks'
          ? 'default'
          : effectiveArchiveType === 'channels'
            ? 'channel'
            : undefined
        : 'default'
      : undefined;
  const showLocalArchived = effectiveArchiveType !== 'cloud';
  const showCloudArchived =
    hasArchivedOriginOptions &&
    (effectiveArchiveType === 'all' || effectiveArchiveType === 'cloud');
  const archivedServerSortBy = toServerArchivedSortBy(effectiveArchivedSort, {
    archivedAtSortSupported,
    createdAtSortSupported,
    questionSortSupported,
  });
  const channelManagementEnabled = Boolean(
    workspace.capabilities?.features.includes('channel_management'),
  );
  const channelGroupingEnabled =
    sessionContent === undefined &&
    selectedSessionSource === 'channel' &&
    channelManagementEnabled;
  // useChannels targets the provider cwd, independent of the selected session.
  // App normalizes an omitted legacy registry to [] in the sidebar props.
  const registry = workspace.capabilities?.workspaces;
  const channelCatalogTrusted =
    Boolean(workspace.workspaceCwd) &&
    [registry, providedWorkspaces].every((entries) =>
      entries === undefined || (registry === undefined && !entries.length)
        ? true
        : entries.find((entry) => entry.cwd === workspace.workspaceCwd)
            ?.trusted === true,
    );
  const channelCatalogEnabled = channelGroupingEnabled && channelCatalogTrusted;
  const channelCatalogScope = useMemo(
    () => ({
      client: workspace.client,
      cwd: workspace.workspaceCwd,
      trusted: channelCatalogTrusted,
    }),
    [workspace.client, workspace.workspaceCwd, channelCatalogTrusted],
  );
  const {
    data: channelCatalogData,
    catalog: channelTypeCatalog,
    channels: channelInstances,
    reload: reloadChannelCatalog,
    error: channelCatalogError,
  } = useChannels({
    autoLoad: channelCatalogEnabled,
    enabled: channelCatalogEnabled,
    catalogScope: channelCatalogScope,
  });
  const sessionArchiveEnabled = Boolean(
    connection.capabilities?.features?.includes('session_archive'),
  );
  const sessionMoveEnabled = Boolean(
    connection.capabilities?.features?.includes('session_move_v1'),
  );
  const workspaceQualifiedRestCoreEnabled = Boolean(
    connection.capabilities?.features?.includes(
      'workspace_qualified_rest_core',
    ),
  );
  const workspaceSessionLiveStateSupported = Boolean(
    sessionContent === undefined &&
      connection.capabilities?.features?.includes(
        'workspace_session_live_state',
      ) &&
      typeof workspace.client.getWorkspaceSessionLiveState === 'function',
  );
  const workspaceSessionLiveStateBatchSupported = Boolean(
    connection.capabilities?.features?.includes(
      SESSION_LIVE_STATE_BATCH_FEATURE,
    ) && typeof workspace.client.getSessionsLiveState === 'function',
  );
  const sessionCatalogBatchSupported = Boolean(
    connection.capabilities?.features?.includes('session_catalog_batch'),
  );
  const sessionCatalogRequestsEnabled =
    sessionContent === undefined && connection.capabilities !== undefined;
  const workspaceSessionMetadataEnabled = Boolean(
    connection.capabilities?.features?.includes('workspace_session_metadata'),
  );
  // Phase 4: registered workspaces on a multi-workspace daemon (absent or a
  // single entry otherwise). Drives the new-session workspace picker.
  const workspaces = useMemo(
    () => providedWorkspaces ?? workspace.capabilities?.workspaces ?? [],
    [providedWorkspaces, workspace.capabilities?.workspaces],
  );
  const [workspaceFilterPreference, setWorkspaceFilterPreference] = useState(
    () => ({
      host: sortHost,
      value: readWorkspaceFilter(sortHost),
    }),
  );
  const workspaceFilter =
    workspaceFilterPreference.host === sortHost
      ? workspaceFilterPreference.value
      : readWorkspaceFilter(sortHost);
  const changeWorkspaceFilter = (value: WorkspaceFilter) => {
    writeWorkspaceFilter(sortHost, value);
    setWorkspaceFilterPreference({ host: sortHost, value });
    // A collapsed list would leave the selected group nowhere to render.
    if (isManagedWorkspaceFilter(value) && !projectsExpanded) {
      setProjectsExpanded(true);
      writeWorkspaceExpanded('projects', true);
    }
  };
  // Display-only ordering preference, scoped per daemon host so two hosts
  // never share one list. Workspaces the stored order does not mention (new
  // registrations) keep the daemon's order after the listed ones.
  const workspaceOrderScope = useMemo(
    () => (workspace.baseUrl || window.location.origin).replace(/\/+$/, ''),
    [workspace.baseUrl],
  );
  const workspaceFeatures =
    workspace.capabilities?.features ?? connection.capabilities?.features;
  const workspaceGitPrs =
    projectFeaturesEnabled &&
    (workspaceFeatures?.includes('workspace_github_prs') ||
      connection.capabilities?.features?.includes('workspace_github_prs'))
      ? onOpenGitPrs
      : undefined;
  const workspaceGitWorktrees = worktreesFeature(
    projectFeaturesEnabled,
    workspaceFeatures,
    connection.capabilities?.features,
    onOpenGitWorktrees,
  );
  const liveVoiceEnabled = Boolean(
    workspaceFeatures?.includes('realtime_voice') ||
      workspaceFeatures?.includes('realtime_voice_web') ||
      connection.capabilities?.features?.includes('realtime_voice') ||
      connection.capabilities?.features?.includes('realtime_voice_web'),
  );
  const registeredPrimaryWorkspace = workspaces.find((entry) => entry.primary);
  const branchWorkspaceCwd =
    registeredPrimaryWorkspace?.trusted &&
    registeredPrimaryWorkspace.kind !== 'live' &&
    workspaceFeatures?.includes('session_branch') &&
    sessionActionItems.has('branch')
      ? registeredPrimaryWorkspace.cwd
      : undefined;
  const { workspaceCatalogAdvertised, primaryWorkspaceCwd } =
    resolveParentNavigationWorkspaceFacts({
      workspaces,
      workspaceCapabilities: workspace.capabilities,
      connectionCapabilities: connection.capabilities,
      connectionWorkspaceCwd: connection.workspaceCwd,
    });
  const localOrderServerEnabled =
    workspaceFeatures?.includes('workspace_order') === true;
  const reportWorkspaceOrderError = useCallback(
    (error: unknown) =>
      onError(
        new Error(t('sidebar.workspaceOrderError'), { cause: error }),
        t('sidebar.workspaceOrderError'),
      ),
    [onError, t],
  );
  const {
    order: workspaceOrder,
    canReorder: localCanReorder,
    saveOrder: saveLocalOrder,
  } = useWorkspaceOrder({
    client: workspace.client,
    scope: workspaceOrderScope,
    primaryWorkspaceCwd,
    serverEnabled: localOrderServerEnabled,
    onError: reportWorkspaceOrderError,
  });
  const primaryWorkspaceExpansionId = `primary:${
    primaryWorkspaceCwd ?? 'default'
  }`;
  const readPrimaryExpanded = useCallback(() => {
    const workspaceId = registeredPrimaryWorkspace?.id;
    return workspaceId && hasWorkspaceExpansionPreference(workspaceId)
      ? readWorkspaceExpanded(workspaceId)
      : readWorkspaceExpanded(primaryWorkspaceExpansionId);
  }, [registeredPrimaryWorkspace?.id, primaryWorkspaceExpansionId]);
  const workspaceSessionActive =
    Boolean(connection.sessionId) &&
    (connection.sessionContext === undefined ||
      connection.sessionContext.kind === 'workspace');
  const workflowWorkspaceCwd = workspaceSessionActive
    ? connection.sessionContext?.kind === 'workspace'
      ? connection.sessionContext.cwd
      : connection.workspaceCwd
    : (lockedWorkspaceCwd ?? selectedWorkspaceCwd ?? primaryWorkspaceCwd);
  const workspaceWorkflowsEnabled =
    workspaces.find((entry) => entry.cwd === workflowWorkspaceCwd)
      ?.workflowsEnabled ?? false;
  const workflowsEnabled = workspaceSessionActive
    ? (connection.supportedCommands?.workflowsEnabled ??
      workspaceWorkflowsEnabled)
    : workspaceWorkflowsEnabled;
  const lockedWorkspace = lockedWorkspaceCwd
    ? workspaces.find((entry) => entry.cwd === lockedWorkspaceCwd)
    : undefined;
  const projectName =
    getWorkspaceName(connection.workspaceCwd) || t('sidebar.projectFallback');
  const sidebarWorkspaces = useMemo<DaemonWorkspaceCapability[]>(() => {
    const availableWorkspaces =
      workspaces.length > 0
        ? workspaces
        : projectFeaturesEnabled
          ? [
              {
                id: 'primary',
                cwd: connection.workspaceCwd || projectName,
                primary: true,
                trusted: true,
              },
            ]
          : [];
    const visibleWorkspaces = showLive
      ? availableWorkspaces
      : availableWorkspaces.filter((entry) => entry.kind !== 'live');
    return lockedWorkspaceCwd
      ? visibleWorkspaces.filter((entry) => entry.cwd === lockedWorkspaceCwd)
      : visibleWorkspaces;
  }, [
    connection.workspaceCwd,
    lockedWorkspaceCwd,
    projectName,
    projectFeaturesEnabled,
    showLive,
    workspaces,
  ]);
  const displayedWorkspaces = useMemo(() => {
    if (workspaceFilter === 'all') return sidebarWorkspaces;
    if (workspaceFilter === 'standalone') return [];
    return sidebarWorkspaces.filter(
      (workspace) => `workspace:${workspace.cwd}` === workspaceFilter,
    );
  }, [sidebarWorkspaces, workspaceFilter]);
  const includePrimaryWorkspaceSessions =
    sessionContent === undefined &&
    (!lockedWorkspaceCwd || lockedWorkspace?.primary === true) &&
    (workspaceFilter === 'all' ||
      displayedWorkspaces.some((workspace) => workspace.primary));
  const liveStateWorkspaceCwds = useTrustedWorkspaceCwds(displayedWorkspaces);
  const liveStateWorkspaceCwdSet = useMemo(
    () => new Set(liveStateWorkspaceCwds),
    [liveStateWorkspaceCwds],
  );
  const eventInboxWorkspaceCwds = useMemo(
    () => selectEventInboxWorkspaceCwds(sidebarWorkspaces, isAbsolutePath),
    [sidebarWorkspaces],
  );
  const workspaceSessionLiveStateEnabled =
    workspaceSessionLiveStateSupported && liveStateWorkspaceCwds.length > 0;
  const primaryWorkspaceSessionLiveStateEnabled = Boolean(
    workspaceSessionLiveStateEnabled &&
      primaryWorkspaceCwd &&
      liveStateWorkspaceCwdSet.has(primaryWorkspaceCwd),
  );
  const secondaryWorkspaceCwds = useMemo(
    () =>
      displayedWorkspaces
        .filter(
          (entry) => !entry.primary && entry.trusted && entry.kind !== 'live',
        )
        .map((entry) => entry.cwd),
    [displayedWorkspaces],
  );
  const archivedProjectWorkspaces = useMemo(
    () => sidebarWorkspaces.filter((entry) => entry.kind !== 'live'),
    [sidebarWorkspaces],
  );
  const orderedArchivedProjectWorkspaces = useMemo(
    () => orderWorkspaces(archivedProjectWorkspaces, workspaceOrder),
    [archivedProjectWorkspaces, workspaceOrder],
  );
  const archivedIncludePrimaryWorkspaceSessions =
    sessionContent === undefined &&
    (!lockedWorkspaceCwd || lockedWorkspace?.primary === true);
  const archivedSecondaryWorkspaceCwds = useMemo(
    () =>
      archivedProjectWorkspaces
        .filter((entry) => !entry.primary && entry.trusted)
        .map((entry) => entry.cwd),
    [archivedProjectWorkspaces],
  );
  const primaryGroupCwd = primaryWorkspaceCwd || '';
  const secondaryWorkspaceSessionLiveStateEnabled =
    workspaceSessionLiveStateEnabled &&
    secondaryWorkspaceCwds.length > 0 &&
    secondaryWorkspaceCwds.every((cwd) => liveStateWorkspaceCwdSet.has(cwd));
  const [workspaceSessionsReloadToken, setWorkspaceSessionsReloadToken] =
    useState(0);
  const [primaryGroupVisibleCounts, setPrimaryGroupVisibleCounts] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const {
    sessions: primaryFirstPageSessions,
    loading,
    stale: primaryFirstPageStale,
    error,
    data: sessionsPage,
    nextCursor: primaryFirstPageNextCursor,
    truncated: sessionsTruncated,
    reload,
    deleteSession,
    exportSession,
    archiveSession,
    catalogQuery,
  } = useWebShellSessions({
    autoLoad:
      sessionCatalogRequestsEnabled && !primaryWorkspaceSessionLiveStateEnabled,
    enabled: includePrimaryWorkspaceSessions,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active',
    ...(groupByParent ? { groupByParent: true } : {}),
    ...(requestSort ? { sortBy: requestSort } : {}),
    ...(selectedSessionSource ? { sourceType: selectedSessionSource } : {}),
    ...(organizationEnabled
      ? { view: 'organized' as const, group: 'all' }
      : {}),
  });
  const primaryPagedSessions = useWorkspaceSessionPages({
    client: workspace.client,
    query: catalogQuery,
    capabilities: workspace.capabilities,
    workspaceCwd: primaryWorkspaceCwd,
    firstPageSessions: primaryFirstPageSessions,
    firstPageNextCursor: primaryFirstPageNextCursor,
    firstPageLoading: loading || Boolean(primaryFirstPageStale),
    enabled: includePrimaryWorkspaceSessions,
    scopeKey: `${primaryWorkspaceCwd ?? ''}\0${groupByParent}\0${requestSort ?? ''}\0${selectedSessionSource ?? ''}\0${organizationEnabled ? 'org' : 'raw'}`,
    reloadToken: workspaceSessionsReloadToken,
    hidePinned: selectedSessionSource !== 'channel',
    groupedReveal: {
      getSections: () => channelSessionSections ?? sessionSections,
      setVisibleCounts: setPrimaryGroupVisibleCounts,
    },
  });
  const {
    sessions,
    nextCursor: sessionsNextCursor,
    reset: resetPrimaryPages,
  } = primaryPagedSessions;
  // Header counts for the primary workspace, whose sessions this component
  // lists itself (the section only renders the folder header for it).
  const primarySessionStats = useMemo(
    () =>
      includePrimaryWorkspaceSessions && sessionsPage !== undefined
        ? summarizeSessions(
            sessions,
            // Either more pages follow, or the daemon capped its scan and
            // marked the page a lower bound.
            Boolean(sessionsNextCursor) || sessionsTruncated === true,
          )
        : undefined,
    [
      includePrimaryWorkspaceSessions,
      sessions,
      sessionsNextCursor,
      sessionsPage,
      sessionsTruncated,
    ],
  );
  // The catalog starts with loading=false before its subscription requests
  // data, so !loading is not “settled”. Treat the first data as the ready signal (empty
  // lists are still defined data) so the initial-catalog latch waits. Errors
  // must NOT settle it: a latch consumed against a failed request would treat
  // every section from the eventual successful reload as brand-new,
  // auto-collapsing and persisting over the user's restored expansions.
  const sessionsCatalogReady =
    !organizationEnabled ||
    !includePrimaryWorkspaceSessions ||
    sessionsPage !== undefined;
  // Which source the settled sessions page belongs to. Switching the source
  // changes the catalog query key, whose entry starts without a page
  // (undefined), so reconciliation must not run until a page fetched for the
  // new source settles — otherwise the other source's sections would be
  // consumed as the new source's initial catalog.
  const lastSettledSessionsPageRef = useRef(sessionsPage);
  const settledSessionsSourceRef = useRef<SidebarSessionSource>(sessionSource);
  useEffect(() => {
    // An undefined page is the empty pre-settle snapshot, not a settled fetch.
    if (sessionsPage === undefined) return;
    if (lastSettledSessionsPageRef.current !== sessionsPage) {
      lastSettledSessionsPageRef.current = sessionsPage;
      settledSessionsSourceRef.current = sessionSource;
    }
  }, [sessionsPage, sessionSource]);
  const loadPinnedSessions =
    organizationEnabled && selectedSessionSource !== 'channel';
  const { sessions: primaryPinnedSessions, data: primaryPinnedSessionsPage } =
    usePrimaryPinnedCatalog({
      loadPinnedSessions,
      includePrimaryWorkspaceSessions,
      sessionCatalogRequestsEnabled,
      liveStateEnabled: primaryWorkspaceSessionLiveStateEnabled,
      nextCursor: primaryFirstPageNextCursor,
      truncated: sessionsTruncated,
      error: Boolean(error),
      sourceType: selectedSessionSource,
      groupByParent,
      sortBy: requestSort,
    });
  const archivedExpanded = Boolean(archivedSessionsTarget);
  const [standaloneRefreshKey, setStandaloneRefreshKey] = useState(0);
  const [standaloneArchivedStatus, setStandaloneArchivedStatus] = useState<{
    count: number;
    matchedCount?: number;
    hasMore?: boolean;
    loading: boolean;
    error: boolean;
  }>({
    count: 0,
    matchedCount: 0,
    hasMore: false,
    loading: false,
    error: false,
  });
  const [pinnedExpanded, setPinnedExpanded] = useState(true);
  // Pin toggles applied optimistically while the daemon organization RPC is
  // in flight. The catalog store mirrors each toggle into its loaded pages
  // (applySessionPinToggle); these entries only render rows no loaded page
  // carries yet, and are dropped once one does or rolled back on RPC failure.
  const [optimisticPins, setOptimisticPins] = useState<
    ReadonlyMap<string, OptimisticPinEntry>
  >(() => new Map());
  const {
    sessions: archivedSessions,
    loading: archivedLoading,
    error: archivedError,
    nextCursor: archivedNextCursor,
    reload: reloadArchived,
    deleteSession: deleteArchivedSession,
    unarchiveSession,
    catalogQuery: archivedCatalogQuery,
  } = useWebShellSessions({
    autoLoad:
      sessionCatalogRequestsEnabled && !primaryWorkspaceSessionLiveStateEnabled,
    enabled:
      sessionArchiveEnabled &&
      archivedExpanded &&
      archivedIncludePrimaryWorkspaceSessions &&
      showLocalArchived,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'archived',
    ...(archivedServerSortBy ? { sortBy: archivedServerSortBy } : {}),
    ...(archiveSourceType ? { sourceType: archiveSourceType } : {}),
  });
  type ArchivedExtraPageState = {
    sessions: DaemonSessionSummary[];
    nextCursor?: string;
    loading: boolean;
    error?: string;
  };
  const [archivedExtraPagesByCwd, setArchivedExtraPagesByCwd] = useState<
    Record<string, ArchivedExtraPageState>
  >({});
  const archivedExtraPagesRef = useRef<Record<string, ArchivedExtraPageState>>(
    archivedExtraPagesByCwd,
  );
  archivedExtraPagesRef.current = archivedExtraPagesByCwd;
  const archivedPaginationGenerationRef = useRef(0);
  useEffect(() => {
    archivedPaginationGenerationRef.current += 1;
    setArchivedSearchQuery('');
    setArchiveType('all');
    setArchivedWorkspaceFilter('all');
    setKnownStandaloneArchivedCount(0);
    setArchivedExtraPagesByCwd({});
  }, [sortHost, primaryWorkspaceCwd]);
  useEffect(() => {
    if (
      shouldResetArchivedWorkspaceFilter(
        effectiveArchiveType,
        archivedWorkspaceFilter,
      )
    ) {
      setArchivedWorkspaceFilter('all');
    }
  }, [effectiveArchiveType, archivedWorkspaceFilter]);
  useEffect(() => {
    archivedPaginationGenerationRef.current += 1;
    setArchivedExtraPagesByCwd({});
  }, [
    archivedExpanded,
    showLocalArchived,
    archiveSourceType,
    archivedServerSortBy,
  ]);
  const [groups, setGroups] = useState<DaemonSessionGroup[]>([]);
  const [menuGroups, setMenuGroups] = useState<DaemonSessionGroup[]>([]);
  const [menuGroupsWorkspaceCwd, setMenuGroupsWorkspaceCwd] = useState<
    string | undefined
  >(undefined);
  const [colorOptions, setColorOptions] = useState<
    DaemonSessionGroupPresetColor[]
  >([]);
  const [groupBusy, setGroupBusy] = useState(false);
  const [editingSessionIdentity, setEditingSessionIdentity] = useState<
    string | null
  >(null);
  const [editingSession, setEditingSession] =
    useState<DaemonSessionSummary | null>(null);
  // Mirrors editingSessionIdentity for promise callbacks that outlive the
  // render where the rename started.
  const editingSessionIdentityRef = useRef<string | null>(null);
  // Drafts outlive the row: a catalog refresh can remount it (for example
  // the group catalog arriving after the session list), and the editor's
  // local state would otherwise fall back to the stored title. A ref, not
  // state, so recording a keystroke does not re-render the list.
  const renameDraftsRef = useRef(new Map<string, string>());
  const [busySessionIds, setBusySessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const busySessionIdsRef = useRef<Set<string>>(new Set());
  const [exportingSessionIds, setExportingSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const exportingSessionIdsRef = useRef<Set<string>>(new Set());
  const [standaloneSessionIds, setStandaloneSessionIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const standaloneAttention = useStandaloneAttentionSessions();
  const [creatingSession, setCreatingSession] = useState(false);
  const creatingSessionRef = useRef(false);
  // The workspace whose header menu is open: its action wrapper must stay
  // visible while the (portalled) menu holds hover and focus, or Escape
  // would return focus to a hidden trigger and strand it on the body.
  const [openWorkspaceMenuId, setOpenWorkspaceMenuId] = useState<string | null>(
    null,
  );
  const [deleteCandidate, setDeleteCandidate] =
    useState<DaemonSessionSummary | null>(null);
  const [moveCandidate, setMoveCandidate] =
    useState<DaemonSessionSummary | null>(null);
  const [moveSubmitting, setMoveSubmitting] = useState(false);
  const [moveError, setMoveError] = useState<string | undefined>();
  const [bulkDeleteCandidate, setBulkDeleteCandidate] =
    useState<BulkDeleteCandidate | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedSessions, setSelectedSessions] = useState(
    () => new Map<string, DaemonSessionSummary>(),
  );
  const [bulkWorking, setBulkWorking] = useState(false);
  const setPrimaryGroupVisibleCount = useCallback(
    (sectionId: string, nextCount: number) => {
      setPrimaryGroupVisibleCounts((current) => {
        const prev = current.get(sectionId) ?? SIDEBAR_SESSION_PREVIEW_LIMIT;
        if (prev === nextCount) return current;
        const next = new Map(current);
        if (nextCount === SIDEBAR_SESSION_PREVIEW_LIMIT) next.delete(sectionId);
        else next.set(sectionId, nextCount);
        return next;
      });
    },
    [],
  );
  const selectionGeneration = useRef(0);
  const selectedSessionsRef = useRef(selectedSessions);
  useLayoutEffect(() => {
    selectedSessionsRef.current = selectedSessions;
  }, [selectedSessions]);
  const refreshSelectedSession = useCallback(
    (
      identity: string,
      state: Pick<
        DaemonSessionSummary,
        | 'isPinned'
        | 'hasActivePrompt'
        | 'activeWorkState'
        | 'hasRunningBackgroundTasks'
      >,
    ) => {
      setSelectedSessions((previous) => {
        const selected = previous.get(identity);
        if (
          !selected ||
          (selected.isPinned === state.isPinned &&
            selected.hasActivePrompt === state.hasActivePrompt &&
            selected.activeWorkState === state.activeWorkState &&
            selected.hasRunningBackgroundTasks ===
              state.hasRunningBackgroundTasks)
        )
          return previous;
        return new Map(previous).set(identity, { ...selected, ...state });
      });
    },
    [],
  );
  const exitSelection = useCallback(() => {
    selectionGeneration.current += 1;
    setBulkDeleteCandidate(null);
    setSelectionMode(false);
    setSelectedSessions(new Map());
  }, []);
  useEffect(() => {
    exitSelection();
  }, [
    primaryWorkspaceCwd,
    collapsed,
    sectionView,
    workspace.client,
    focusedHostOrigin,
    lockedWorkspaceCwd,
    sessionContent,
    workspaceFilter,
    exitSelection,
  ]);
  useEffect(() => {
    if (!selectionMode || bulkWorking || bulkDeleteCandidate) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) exitSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectionMode, bulkWorking, bulkDeleteCandidate, exitSelection]);
  const [actionSheetTarget, setActionSheetTarget] =
    useState<ActionSheetTarget | null>(null);
  const [detailsDialogTarget, setDetailsDialogTarget] = useState<Pick<
    ActionSheetTarget,
    | 'session'
    | 'identity'
    | 'standalone'
    | 'workspaceLabel'
    | 'childSessionCount'
    | 'stack'
  > | null>(null);
  const [actionSheetGroupsLoading, setActionSheetGroupsLoading] =
    useState(false);
  const [renameDialogTarget, setRenameDialogTarget] = useState<{
    session: DaemonSessionSummary;
    value: string;
  } | null>(null);
  const [groupMenu, setGroupMenu] = useState<GroupMenuState | null>(null);
  const groupMenuOpenRef = useRef(
    groupMenu !== null || actionSheetTarget !== null,
  );
  useEffect(() => {
    groupMenuOpenRef.current = groupMenu !== null || actionSheetTarget !== null;
  }, [actionSheetTarget, groupMenu]);
  const [groupEditor, setGroupEditor] = useState<GroupEditorState | null>(null);
  const [groupName, setGroupName] = useState('');
  const [groupColor, setGroupColor] = useState<DaemonSessionGroupColor>('blue');
  const [lastValidCustomGroupColor, setLastValidCustomGroupColor] =
    useState<DaemonSessionGroupHexColor>(DEFAULT_CUSTOM_GROUP_COLOR);
  const [deleteGroupCandidate, setDeleteGroupCandidate] = useState<{
    group: DaemonSessionGroup;
    workspaceCwd?: string;
  } | null>(null);
  const [collapsedSessionSectionIds, setCollapsedSessionSectionIds] = useState<
    Set<string>
  >(
    () =>
      new Set(
        Array.from(readCollapsedSessionSectionIds()).filter(
          isPrimaryCollapsedSectionId,
        ),
      ),
  );
  const knownSessionSectionIdsRef = useRef<Set<string>>(new Set());
  // Dedicated first-sync latch, keyed by session source: each source's first
  // settled catalog only registers section ids. Without per-source latches the
  // Tasks settle consumes the shared latch and the first Channels visit treats
  // every platform section as brand-new, auto-collapsing and persisting them.
  // Do not infer this from knownSessionSectionIdsRef.size — seeding that set
  // early would make the first real sync look mid-session and auto-collapse
  // restored expansions.
  const awaitingInitialSessionCatalogBySourceRef = useRef<
    Record<SidebarSessionSource, boolean>
  >({ default: true, channel: true });
  const [groupsCatalogReady, setGroupsCatalogReady] =
    useState(!organizationEnabled);
  // organizationEnabled can flip true mid-session (capabilities can land after
  // the flat sessions request settles). Close the gate during that same render:
  // deferring to the reload effect would let the auto-collapse effect consume
  // the first-sync latch against the stale pre-organized catalog first.
  const [prevOrganizationEnabled, setPrevOrganizationEnabled] =
    useState(organizationEnabled);
  if (prevOrganizationEnabled !== organizationEnabled) {
    setPrevOrganizationEnabled(organizationEnabled);
    setGroupsCatalogReady(!organizationEnabled);
    if (organizationEnabled) {
      // An org-disabled settle may already have consumed the Tasks latch
      // against scheduled-task sections alone — possibly while the Channels
      // tab was selected. Re-arm the source whose catalog gains manual
      // groups so the first organized settle registers them as initial
      // instead of collapsing them.
      awaitingInitialSessionCatalogBySourceRef.current.default = true;
    }
  }
  // The channel-grouping branch clears `groups` while the Channels tab is
  // selected; when switching back to Tasks, close the gate during that same
  // render so the settle cannot consume the first-sync latch against the
  // empty catalog before the organized groups reload lands.
  const [prevSessionSource, setPrevSessionSource] = useState(sessionSource);
  if (prevSessionSource !== sessionSource) {
    setPrevSessionSource(sessionSource);
    if (
      organizationEnabled &&
      sessionSource === 'default' &&
      channelManagementEnabled
    ) {
      setGroupsCatalogReady(false);
    }
  }
  const [projectExpanded, setProjectExpanded] = useState(() =>
    readPrimaryExpanded(),
  );
  // The live-state group subscriptions are expansion-scoped, so a collapsed
  // primary has no group catalog to wait for. Without the coverage condition
  // the readiness effect below latches groupsCatalogReady to false forever and
  // reloadGroups() never runs, leaving the primary menu without a group label.
  const primaryWorkspaceLiveStateGroupsEnabled =
    primaryWorkspaceSessionLiveStateEnabled &&
    organizationEnabled &&
    !channelGroupingEnabled &&
    projectExpanded;
  const [projectSessionVisibleCount, setProjectSessionVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [workspaceExpansionRequest, setWorkspaceExpansionRequest] = useState<{
    scope: string;
    expanded: boolean;
  }>();
  const [secondaryWorkspaceExpanded, setSecondaryWorkspaceExpanded] = useState<
    Record<string, boolean>
  >({});
  useEffect(() => {
    if (workspaceExpansionRequest) setWorkspaceExpansionRequest(undefined);
  }, [workspaceExpansionRequest]);
  const sidebarBodyRef = useRef<HTMLDivElement>(null);
  const workspaceListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setWorkspaceExpansionRequest(undefined);
    setSecondaryWorkspaceExpanded({});
  }, [workspaceOrderScope, primaryWorkspaceCwd]);
  const [projectsExpanded, setProjectsExpanded] = useState(
    () => hideProjectHeader || readWorkspaceExpanded('projects'),
  );
  const [collapsedSessionsOpen, setCollapsedSessionsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchTriggerRef = useRef<HTMLElement | null>(null);
  const [bodyScrolled, setBodyScrolled] = useState(false);
  const [workspaceRenameCandidate, setWorkspaceRenameCandidate] =
    useState<DaemonWorkspaceCapability | null>(null);
  const [workspaceRenameSubmitting, setWorkspaceRenameSubmitting] =
    useState(false);
  const sidebarMountedRef = useRef(false);
  const [autoExpandWorkspace, setAutoExpandWorkspace] = useState<{
    id: string;
    key: string;
  } | null>(null);
  // Keep the token for WorkspaceSection's group and Git consumers. Session
  // catalogs are invalidated directly through their owning workspace.
  const bumpWorkspaceReload = useCallback(() => {
    setWorkspaceSessionsReloadToken((v) => v + 1);
  }, []);

  useEffect(() => {
    // The five-row preview is scoped per source and per primary workspace;
    // reset the expanded count when either changes, not only on collapse.
    setProjectSessionVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    setPrimaryGroupVisibleCounts((current) =>
      current.size === 0 ? current : new Map(),
    );
    if (!projectExpanded) resetPrimaryPages();
  }, [
    projectExpanded,
    primaryWorkspaceExpansionId,
    selectedSessionSource,
    resetPrimaryPages,
  ]);

  const previousPrimaryExpansionRef = useRef({
    id: primaryWorkspaceExpansionId,
    registeredId: registeredPrimaryWorkspace?.id,
    scope: workspaceOrderScope,
  });
  useEffect(() => {
    const previous = previousPrimaryExpansionRef.current;
    previousPrimaryExpansionRef.current = {
      id: primaryWorkspaceExpansionId,
      registeredId: registeredPrimaryWorkspace?.id,
      scope: workspaceOrderScope,
    };
    if (
      previous.scope === workspaceOrderScope &&
      previous.registeredId === undefined &&
      registeredPrimaryWorkspace?.id !== undefined &&
      previous.id !== registeredPrimaryWorkspace.id
    ) {
      migrateWorkspaceExpansionPreference(
        previous.id,
        registeredPrimaryWorkspace.id,
      );
    }
    setProjectExpanded(readPrimaryExpanded());
  }, [
    primaryWorkspaceExpansionId,
    registeredPrimaryWorkspace?.id,
    workspaceOrderScope,
    readPrimaryExpanded,
  ]);

  useEffect(() => {
    sidebarMountedRef.current = true;
    return () => {
      sidebarMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    setSearchOpen(false);
  }, [sectionView]);
  useEffect(() => {
    if (!searchOpen || sectionView) onSearchQueryChange?.('');
  }, [onSearchQueryChange, searchOpen, sectionView]);
  const [completedUnreadIds, setCompletedUnreadIds] = useState<Set<string>>(
    () => new Set(),
  );
  const sidebarRef = useRef<HTMLElement>(null);
  const { sidebarWidth, sidebarMinWidth, isResizing, startResize } =
    useSidebarResize({
      sidebarRef,
      railLayout,
      containerWidth,
      collapsed,
      mobileOpen,
      onCollapsedChange,
    });
  const groupMenuRef = useRef<HTMLDivElement>(null);
  // Portal content and the More trigger may live in different DOM roots.
  const groupMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const groupMenuOpeningRef = useRef(false);
  const rowMenuAnchor = useRowMenuAnchor(
    groupMenu,
    detailsDialogTarget,
    actionSheetTarget,
  );
  const groupMenuRequestRef = useRef(0);
  const invalidateGroupCatalogRequests = useCallback((): number => {
    const requestId = groupMenuRequestRef.current + 1;
    groupMenuRequestRef.current = requestId;
    groupMenuOpeningRef.current = false;
    rowMenuAnchor.cancelGroup();
    setGroupMenu(null);
    setActionSheetGroupsLoading(false);
    return requestId;
  }, [rowMenuAnchor]);
  const closeActionSheet = useCallback(
    (sessionIdentity?: string) => {
      if (
        !actionSheetTarget ||
        (sessionIdentity !== undefined &&
          actionSheetTarget.identity !== sessionIdentity)
      ) {
        return;
      }
      invalidateGroupCatalogRequests();
      setActionSheetTarget(null);
    },
    [actionSheetTarget, invalidateGroupCatalogRequests],
  );
  const closeActionSheetRef = useRef(closeActionSheet);
  useLayoutEffect(() => {
    closeActionSheetRef.current = closeActionSheet;
  }, [closeActionSheet]);
  const focusGroupMenuSelection = useCallback(() => {
    const items = Array.from(
      groupMenuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button:not(:disabled)',
      ) ?? [],
    );
    const selected =
      items.find((item) => item.getAttribute('aria-checked') === 'true') ??
      items[0];
    selected?.focus();
  }, []);
  const sessionMenuPointerDismissRef = useRef(false);
  const sessionMenuOpenRef = useRef(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const renameFocusSuppressRef = useRef(false);
  const handleSessionMenuOpenChange = useCallback((open: boolean) => {
    sessionMenuOpenRef.current = open;
    setSessionMenuOpen(open);
    if (open) {
      // Pointer dismissal belongs to the menu that closed, not a later one.
      sessionMenuPointerDismissRef.current = false;
      renameFocusSuppressRef.current = false;
    }
  }, []);
  const handleSessionMenuPointerDownOutside = useCallback(() => {
    sessionMenuPointerDismissRef.current = true;
  }, []);
  const handleSessionMenuCloseAutoFocus = useCallback(
    (event: Event) => {
      if (renameFocusSuppressRef.current) {
        renameFocusSuppressRef.current = false;
        event.preventDefault();
        return;
      }
      if (groupMenu?.parentMenu === event.currentTarget) {
        focusGroupMenuSelection();
        event.preventDefault();
        return;
      }
      if (!sessionMenuPointerDismissRef.current) return;
      sessionMenuPointerDismissRef.current = false;
      event.preventDefault();
    },
    [focusGroupMenuSelection, groupMenu],
  );
  const isCollapsedCloseBlocked = useCallback(
    (allowPendingGroupClose = false) =>
      searchOpen ||
      sessionMenuOpenRef.current ||
      (!allowPendingGroupClose && groupMenuOpeningRef.current) ||
      groupMenu !== null ||
      deleteCandidate !== null ||
      bulkDeleteCandidate !== null ||
      actionSheetTarget !== null ||
      detailsDialogTarget !== null ||
      renameDialogTarget !== null,
    [
      actionSheetTarget,
      bulkDeleteCandidate,
      deleteCandidate,
      detailsDialogTarget,
      groupMenu,
      renameDialogTarget,
      searchOpen,
    ],
  );
  const previousRunningBySourceRef = useRef<
    Record<SidebarSessionSource, Map<string, boolean> | null>
  >({ default: null, channel: null });
  const previousSecondaryRunningBySourceRef = useRef<
    Record<SidebarSessionSource, Map<string, boolean> | null>
  >({ default: null, channel: null });
  const lastTrackedSessionSourceRef = useRef(sessionSource);
  const autoOpenedContextRef = useRef<string | null>(null);
  const currentSessionId = connection.sessionId;
  const workspaceRemovalEnabled = Boolean(
    connection.capabilities?.features?.includes('workspace_runtime_removal'),
  );
  const workspaceTrustGrantEnabled = Boolean(
    connection.capabilities?.features?.includes('workspace_trust_grant') ||
      workspace.capabilities?.features?.includes('workspace_trust_grant'),
  );
  const workspaceSplitSkillsEnabled = Boolean(
    connection.capabilities?.features?.includes(
      'workspace_skills_config_runtime',
    ) ||
      workspace.capabilities?.features?.includes(
        'workspace_skills_config_runtime',
      ),
  );
  const workspaceRenameEnabled = Boolean(
    connection.capabilities?.features?.includes(
      'dynamic_workspace_registration',
    ),
  );
  // Host-local affordance: the daemon opens the folder on ITS host, so the
  // button is only honest when the browser sits on that same machine.
  const localOpenEnabled =
    Boolean(
      connection.capabilities?.features?.includes('workspace_local_open'),
    ) && isLocalDaemon();
  const localTerminalEnabled =
    Boolean(
      connection.capabilities?.features?.includes('workspace_local_terminal'),
    ) && isLocalDaemon();
  const workspaceOverviewEnabled = workspaceOverview !== false;
  const workspaceOverviewItems =
    workspaceOverview === false
      ? DEFAULT_WORKSPACE_OVERVIEW_ITEMS
      : (workspaceOverview?.items ?? DEFAULT_WORKSPACE_OVERVIEW_ITEMS);
  const canExportSessions =
    connection.capabilities?.features?.includes('session_export') ?? false;
  const canExportWorkspaceSessions =
    connection.capabilities?.features?.includes('workspace_session_export') ??
    false;
  const canExportArchivedSessions =
    connection.capabilities?.features?.includes(
      'workspace_archived_session_export',
    ) ?? false;
  const currentSessionIdentity =
    currentSessionId && connection.sessionContext?.kind !== 'standalone'
      ? getSessionIdentity(
          currentSessionId,
          connection.workspaceCwd || primaryWorkspaceCwd,
        )
      : null;
  const currentRowIdentity =
    currentSessionId && connection.sessionContext?.kind === 'standalone'
      ? JSON.stringify(['standalone', currentSessionId])
      : currentSessionIdentity;
  const activityEnabled = organizationEnabled && !sectionView;
  const activityDateProjectWorkspaces = displayedWorkspaces.filter(
    (entry) => entry.kind !== 'live',
  );
  const activityDateGroupingSupported =
    activityEnabled &&
    workspaceQualifiedRestCoreEnabled &&
    selectedSessionSource !== 'channel' &&
    managedWorkspaces === undefined &&
    activityDateProjectWorkspaces.length > 0 &&
    activityDateProjectWorkspaces.every(
      (entry) =>
        entry.trusted &&
        isAbsolutePath(entry.cwd) &&
        liveStateWorkspaceCwdSet.has(entry.cwd),
    );
  const sessionGroupBy = activityDateGroupingSupported
    ? groupByPreference.host === sortHost
      ? groupByPreference.value
      : readSessionGroupBy(sortHost)
    : 'workspace';
  const [view, setView] = useState<{ host: string; value: SessionView }>({
    host: sortHost,
    value: 'workspace',
  });
  const canShowRecent =
    workspaceQualifiedRestCoreEnabled && !hideProjectHeader && !sectionView;
  const canChooseView =
    canShowRecent &&
    selectedSessionSource !== 'channel' &&
    managedWorkspaces === undefined &&
    (workspaceFilter === 'all' ||
      !displayedWorkspaces.some((ws) => ws.kind === 'live'));
  const sessionView =
    canChooseView && view.host === sortHost ? view.value : 'workspace';
  const recentOnly = sessionView !== 'workspace';
  const activityDateMode = !recentOnly && sessionGroupBy === 'activityDate';
  const [activityOpen, setActivityOpen] = useState(false);
  const activityOperationScope = `${focusedHostOrigin}:${JSON.stringify(liveStateWorkspaceCwds)}`;
  const activityOperations = useActivityOperations(activityOperationScope);
  const [activityPreferences, setActivityPreferences] = useState(
    readActivityPreferences,
  );
  useEffect(() => {
    const update = () => setActivityPreferences(readActivityPreferences());
    window.addEventListener(ACTIVITY_PREFERENCES_EVENT, update);
    window.addEventListener('storage', update);
    return () => {
      window.removeEventListener(ACTIVITY_PREFERENCES_EVENT, update);
      window.removeEventListener('storage', update);
    };
  }, []);
  const activityCurrentKey =
    workspaceSessionActive && currentSessionId
      ? activityKey(
          connection.workspaceCwd || primaryWorkspaceCwd || '',
          currentSessionId,
        )
      : undefined;
  const activity = useActivityCatalog({
    client: workspace.client,
    workspaceCwds: liveStateWorkspaceCwds,
    enabled: activityEnabled,
    open: activityOpen || activityDateMode,
    liveStateEnabled: workspaceSessionLiveStateEnabled,
    sortBy: activityDateMode && !activityOpen ? requestSort : recencySort,
    groupByParent: groupByParent && activityDateMode && !activityOpen,
    sourceType:
      activityDateMode && !activityOpen ? selectedSessionSource : undefined,
    currentKey: activityCurrentKey,
    onArchivedCurrent: ({ session }) =>
      onSessionArchived?.(session.sessionId, session.workspaceCwd),
  });
  useEffect(() => {
    setActivityOpen(false);
  }, [workspace.client, lockedWorkspaceCwd, activityEnabled]);
  const toggleActivity = useCallback(() => {
    if (!activityEnabled) return;
    const toggle = () => {
      if (!activityOpen) setSearchOpen(false);
      setActivityOpen((value) => !value);
      if (!activityOpen && !homePreviewOpen && collapsed)
        onCollapsedChange(false);
    };
    if (!activityOpen && !homePreviewOpen && homeHidden) {
      runNavigationWithGuard(() => {
        if (onOpenHome?.() !== false) toggle();
      });
    } else {
      toggle();
    }
  }, [
    activityEnabled,
    activityOpen,
    collapsed,
    homeHidden,
    homePreviewOpen,
    onCollapsedChange,
    onOpenHome,
  ]);
  useEffect(() => {
    if (!activityEnabled) return;
    const listener = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        event.altKey &&
        !event.shiftKey &&
        event.code === 'KeyU'
      ) {
        event.preventDefault();
        toggleActivity();
      } else if (event.key === 'Escape' && activityOpen) {
        // A dialog/menu owns its Escape before the sidebar does.
        if (document.querySelector('[role="dialog"], [role="menu"]')) return;
        event.preventDefault();
        setActivityOpen(false);
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [activityEnabled, activityOpen, toggleActivity]);
  const sessionTransitioning =
    !connection.error &&
    Boolean(
      connection.loadingTranscript ||
        connection.catchingUp ||
        connection.status === 'connecting',
    );
  const [catalogChangeToken, setCatalogChangeToken] = useState(0);
  const activePriorityWorkspaceCwds = useMemo(
    () => [selectedWorkspaceCwd, connection.workspaceCwd],
    [connection.workspaceCwd, selectedWorkspaceCwd],
  );
  const dirtyCatalogWorkspacesRef = useRef<Set<string>>(new Set());
  const consumeLiveStateDirtyWorkspaces = useCallback(() => {
    if (dirtyCatalogWorkspacesRef.current.size === 0) return undefined;
    const dirty = new Set(dirtyCatalogWorkspacesRef.current);
    dirtyCatalogWorkspacesRef.current.clear();
    return dirty;
  }, []);
  const handleLiveStateCatalogChange = useCallback((workspaceCwd?: string) => {
    if (workspaceCwd) dirtyCatalogWorkspacesRef.current.add(workspaceCwd);
    setCatalogChangeToken((count) => count + 1);
  }, []);
  const {
    liveStateGroupCatalogs,
    primaryLiveStateGroupCatalog,
    secondaryActiveQueries,
    secondaryStatusQueriesActive,
    secondaryActiveSnapshots,
    secondaryActiveSessions,
    secondaryPinnedSnapshots,
    secondaryPinnedSessions,
  } = useSidebarSecondaryCatalogs({
    client: workspace.client,
    displayedWorkspaces,
    liveStateWorkspaceCwdSet,
    workspaceOrder,
    primaryWorkspaceCwd,
    primaryExpanded: projectExpanded,
    secondaryExpanded: secondaryWorkspaceExpanded,
    activeWorkspaceCwds: activePriorityWorkspaceCwds,
    workspaceSessionLiveStateEnabled,
    workspaceSessionLiveStateBatchSupported,
    maxBatchWorkspaces:
      workspace.capabilities?.limits?.maxSessionLiveStateBatchWorkspaces,
    sessionLiveStatePollIntervalMs:
      workspace.capabilities?.sessionLiveStatePollIntervalMs,
    organizationEnabled,
    channelGroupingEnabled,
    secondaryWorkspaceCwds,
    requestSort,
    groupByParent,
    selectedSessionSource,
    sessionCatalogRequestsEnabled,
    statusSurfaceHidden,
    secondaryWorkspaceSessionLiveStateEnabled,
    onCatalogVersionChange: handleLiveStateCatalogChange,
  });
  // Every catalog page the sidebar renders pin state from. The pin overlay
  // drop check only asks whether a loaded page carries the toggled row —
  // never which page reference a refresh minted — so churn that recreates
  // pages without touching pin state cannot be mistaken for a refresh.
  const pinCatalogPages = useMemo<PinCatalogPage[]>(() => {
    const pages: PinCatalogPage[] = [];
    if (includePrimaryWorkspaceSessions) {
      pages.push(primaryPinnedSessionsPage);
    }
    for (const snapshot of secondaryPinnedSnapshots) {
      pages.push(snapshot.page?.sessions);
    }
    pages.push(sessionsPage);
    for (const snapshot of secondaryActiveSnapshots) {
      pages.push(snapshot.page?.sessions);
    }
    return pages;
  }, [
    includePrimaryWorkspaceSessions,
    primaryPinnedSessionsPage,
    secondaryActiveSnapshots,
    secondaryPinnedSnapshots,
    sessionsPage,
  ]);
  const secondaryArchivedEnabled =
    archivedExpanded &&
    sessionArchiveEnabled &&
    workspaceQualifiedRestCoreEnabled &&
    showLocalArchived;
  const secondaryArchivedQueries = useMemo<SessionCatalogQuery[]>(
    () =>
      archivedSecondaryWorkspaceCwds.map((workspaceCwd) => ({
        routeKind: 'qualified',
        workspaceCwd,
        options: {
          pageSize: SESSION_LIST_PAGE_SIZE,
          archiveState: 'archived',
          ...(archivedServerSortBy ? { sortBy: archivedServerSortBy } : {}),
          ...(archiveSourceType ? { sourceType: archiveSourceType } : {}),
        },
      })),
    [archivedSecondaryWorkspaceCwds, archivedServerSortBy, archiveSourceType],
  );
  const secondaryArchivedSnapshots = useSessionCatalogQueries(
    workspace.client,
    secondaryArchivedQueries,
    {
      autoLoad:
        sessionCatalogRequestsEnabled &&
        !secondaryWorkspaceSessionLiveStateEnabled,
      enabled: secondaryArchivedEnabled,
    },
  );
  const secondaryArchivedSessions = useMemo(
    () =>
      secondaryArchivedSnapshots.flatMap(
        (snapshot) => snapshot.page?.sessions ?? [],
      ),
    [secondaryArchivedSnapshots],
  );
  const secondaryArchivedCursorByCwd = useMemo(() => {
    const cursors = new Map<string, string>();
    archivedSecondaryWorkspaceCwds.forEach((cwd, index) => {
      const nextCursor = secondaryArchivedSnapshots[index]?.page?.nextCursor;
      if (nextCursor) cursors.set(cwd, nextCursor);
    });
    return cursors;
  }, [archivedSecondaryWorkspaceCwds, secondaryArchivedSnapshots]);
  const secondaryArchivedLoading = secondaryArchivedSnapshots.some(
    (snapshot) => snapshot.loading,
  );
  const secondaryArchivedError = secondaryArchivedSnapshots.some(
    (snapshot) => snapshot.error !== undefined,
  );
  // Start the fresh read before catalog subscriptions auto-load the same entry.
  useLayoutEffect(() => {
    if (
      !archivedExpanded ||
      !showLocalArchived ||
      archiveSourceType === 'channel'
    ) {
      setStandaloneArchivedStatus((current) =>
        current.count === 0 &&
        (current.matchedCount ?? 0) === 0 &&
        !current.hasMore &&
        !current.loading &&
        !current.error
          ? current
          : {
              count: 0,
              matchedCount: 0,
              hasMore: false,
              loading: false,
              error: false,
            },
      );
    }
    if (!archivedExpanded || archiveSourceType === 'channel') {
      setKnownStandaloneArchivedCount(0);
    }
    if (!archivedExpanded || !showLocalArchived) return;
    if (sessionArchiveEnabled) {
      const queries = [
        ...(archivedIncludePrimaryWorkspaceSessions && archivedCatalogQuery
          ? [archivedCatalogQuery]
          : []),
        ...(workspaceQualifiedRestCoreEnabled ? secondaryArchivedQueries : []),
      ];
      if (queries.length > 0) {
        sessionCatalogController.refreshQueries(queries);
      }
    }
  }, [
    archivedCatalogQuery,
    archivedExpanded,
    archivedIncludePrimaryWorkspaceSessions,
    archiveSourceType,
    sessionArchiveEnabled,
    secondaryArchivedQueries,
    sessionCatalogController,
    showLocalArchived,
    workspaceQualifiedRestCoreEnabled,
  ]);
  const liveWorkspaces = useMemo(
    () => displayedWorkspaces.filter((entry) => entry.kind === 'live'),
    [displayedWorkspaces],
  );
  const projectWorkspaces = useMemo(
    () => displayedWorkspaces.filter((entry) => entry.kind !== 'live'),
    [displayedWorkspaces],
  );
  // Only the rendered list is reordered: the derived cwd lists above feed
  // order-sensitive catalog query keys, so reordering them would re-subscribe
  // every secondary workspace's session catalog.
  const showManagedHost = Boolean(managedWorkspaces) && !sectionView;
  const managedOptions = managedSidebarSnapshot?.workspaces;
  const dualSource = showManagedHost && Boolean(onManagedHostFiltersChange);
  const managedOrder = dualSource
    ? managedSidebarSnapshot?.workspaceOrder
    : undefined;
  const {
    slots: workspaceSlots,
    busy: savingLayout,
    saveOrder,
  } = useMixedWorkspaceOrder({
    scope: workspaceOrderScope,
    hasManagedSource: dualSource,
    localCanReorder,
    saveLocalOrder,
    managedOrderHandle: managedOrder,
    onError: reportWorkspaceOrderError,
  });
  const workspaceView = useMemo(
    () =>
      mixedWorkspaceView(
        projectWorkspaces,
        dualSource ? (managedOptions ?? []) : undefined,
        workspaceOrder,
        workspaceFilter,
        managedOrder?.order,
        workspaceSlots,
      ),
    [
      dualSource,
      managedOptions,
      managedOrder?.order,
      projectWorkspaces,
      workspaceFilter,
      workspaceOrder,
      workspaceSlots,
    ],
  );
  const reorderKeys = useMemo(
    () =>
      dualSource
        ? workspaceView.visibleKeys
        : workspaceView.ordered.map((entry) => entry.cwd),
    [dualSource, workspaceView],
  );
  // One rank map per order change keeps every row lookup O(1) at the
  // thousand-workspace scale the managed contract allows.
  const reorderRanks = useMemo(
    () => new Map(reorderKeys.map((key, index) => [key, index])),
    [reorderKeys],
  );
  const reorderEnabled =
    !activityDateMode &&
    !selectionMode &&
    !searchOpen &&
    !lockedWorkspaceCwd &&
    !savingLayout &&
    workspaceFilter === 'all' &&
    reorderKeys.length > 1;
  const allowLocal =
    reorderEnabled && workspaceFeatures !== undefined && localCanReorder;
  // Menu moves stay available in pure-local mode while selecting or searching;
  // only dual-source moves need the full drag gate for a stable slot mapping.
  const localMoveEnabled =
    workspaceFeatures !== undefined &&
    localCanReorder &&
    !lockedWorkspaceCwd &&
    !savingLayout &&
    (!dualSource || reorderEnabled) &&
    reorderKeys.length > 1;
  const allowManaged = reorderEnabled && managedOrder?.canReorder === true;
  const canDragRowKey = useCallback(
    (key: string) =>
      dualSource
        ? key.startsWith('managed:')
          ? allowManaged
          : allowLocal
        : allowLocal,
    [allowLocal, allowManaged, dualSource],
  );
  const workspaceDrag = useWorkspaceDragReorder({
    enabled: reorderEnabled && (allowLocal || allowManaged),
    visibleKeys: reorderKeys,
    canDragKey: canDragRowKey,
    resetKey: JSON.stringify([
      workspaceOrderScope,
      primaryWorkspaceCwd,
      managedOrder?.scope,
    ]),
    scrollContainerRef: sidebarBodyRef,
    onDragStartSideEffect: () => setOpenWorkspaceMenuId(null),
    onReorder: (movedKey, targetKey, after) => {
      const next = dualSource
        ? reorderOrderKeys(reorderKeys, [], movedKey, targetKey, after)
        : reorderWorkspace(reorderKeys, movedKey, targetKey, after);
      if (next) void saveOrder(reorderKeys, next, movedKey);
    },
  });
  const readingAnchor = useSidebarReadingAnchor(
    searchOpen ||
      workspaceDrag.isDragging ||
      activityOpen ||
      liveView ||
      archivedExpanded ||
      sessionContent !== undefined ||
      (homeHidden && !homePreviewOpen) ||
      (!railLayout && collapsed)
      ? null
      : JSON.stringify([
          sortHost,
          primaryWorkspaceCwd,
          currentRowIdentity,
          activePage,
          selectedSessionSource,
          sessionSort,
          sessionGroupBy,
          sessionView,
          workspaceFilter,
          projectExpanded,
          selectionMode,
          mobileOpen,
        ]),
  );
  const setSidebarBody = useCallback(
    (body: HTMLDivElement | null) => {
      sidebarBodyRef.current = body;
      readingAnchor(body);
    },
    [readingAnchor],
  );
  const anyWorkspaceExpanded = useMemo(
    () =>
      projectWorkspaces.some((entry) =>
        entry.primary
          ? projectExpanded
          : (secondaryWorkspaceExpanded[entry.id] ??
            readWorkspaceExpanded(entry.id)),
      ),
    [projectWorkspaces, projectExpanded, secondaryWorkspaceExpanded],
  );
  const toggleAllWorkspaces = () => {
    const expanded = !anyWorkspaceExpanded;
    setWorkspaceExpansionRequest({ scope: workspaceOrderScope, expanded });
    setSecondaryWorkspaceExpanded(
      Object.fromEntries(
        projectWorkspaces.map((entry) => [entry.id, expanded]),
      ),
    );
    setProjectExpanded(expanded);
    setProjectSessionVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    setPrimaryGroupVisibleCounts((current) =>
      current.size === 0 ? current : new Map(),
    );
    writeWorkspaceExpanded(primaryWorkspaceExpansionId, expanded);
    if (registeredPrimaryWorkspace) {
      writeWorkspaceExpanded(registeredPrimaryWorkspace.id, expanded);
    }
    if (expanded) {
      setProjectsExpanded(true);
      writeWorkspaceExpanded('projects', true);
    }
  };
  const moveWorkspaceInList = useCallback(
    (key: string, direction: -1 | 1) => {
      const next = dualSource
        ? moveOrderKey(reorderKeys, [], key, direction)
        : moveWorkspace(reorderKeys, key, direction);
      if (next) void saveOrder(reorderKeys, next, key);
    },
    [dualSource, reorderKeys, saveOrder],
  );
  const resolveSessionWorkspaceScope = useCallback(
    (session: DaemonSessionSummary): SessionWorkspaceScope =>
      resolveHostSessionPrWorkspaceScope({
        sessionWorkspaceCwd: session.workspaceCwd,
        workspaces,
        workspaceCapabilities: workspace.capabilities,
        connectionCapabilities: connection.capabilities,
        connectionWorkspaceCwd: connection.workspaceCwd,
        lockedWorkspaceCwd,
      }),
    [
      connection.capabilities,
      connection.workspaceCwd,
      lockedWorkspaceCwd,
      workspace.capabilities,
      workspaces,
    ],
  );
  const getSessionWorkspaceCwd = useCallback(
    (session: DaemonSessionSummary) =>
      resolveSessionWorkspaceScope(session).cwd,
    [resolveSessionWorkspaceScope],
  );
  const contextOpenPrConsole = usePrConsoleOpener();
  const openPrConsole = onOpenPrConsole ?? contextOpenPrConsole;
  const prConsoleOpener = useCallback(
    (session: DaemonSessionSummary) =>
      openPrConsole
        ? (pr: { number: number; url: string }) =>
            openPrConsole({
              number: pr.number,
              url: pr.url,
              workspaceCwd:
                nonEmptyCwd(getSessionWorkspaceCwd(session)) ??
                session.workspaceCwd,
            })
        : undefined,
    [getSessionWorkspaceCwd, openPrConsole],
  );
  const isMutableSessionScope = useCallback(
    (scope: SessionWorkspaceScope) =>
      scope.kind === 'primary' || scope.kind === 'locked',
    [],
  );
  const canUseWorkspaceQualifiedActions = useCallback(
    (scope: SessionWorkspaceScope) =>
      scope.kind === 'primary' ||
      ((scope.kind === 'locked' || scope.kind === 'restricted') &&
        workspaceQualifiedRestCoreEnabled),
    [workspaceQualifiedRestCoreEnabled],
  );
  // Organization (pin/group) is safe for any trusted workspace — not just
  // locked ones — because it only mutates display metadata, never executes
  // code or touches the filesystem.
  const canUseOrganizationActions = useCallback(
    (scope: SessionWorkspaceScope) => {
      if (scope.kind === 'unknown' || scope.kind === 'untrusted') return false;
      return scope.kind === 'primary' || workspaceQualifiedRestCoreEnabled;
    },
    [workspaceQualifiedRestCoreEnabled],
  );
  const getSessionWorkspaceActions = useCallback(
    (session: DaemonSessionSummary) => {
      const scope = resolveSessionWorkspaceScope(session);
      if (scope.kind === 'primary') return workspaceActions;
      if (scope.kind === 'locked' || scope.kind === 'restricted') {
        return workspace.client.workspaceByCwd(scope.cwd);
      }
      return undefined;
    },
    [resolveSessionWorkspaceScope, workspace.client, workspaceActions],
  );
  const getIdentityForSession = useCallback(
    (session: DaemonSessionSummary) =>
      getSessionIdentity(session.sessionId, getSessionWorkspaceCwd(session)),
    [getSessionWorkspaceCwd],
  );
  const applyOptimisticPin = useCallback(
    (session: DaemonSessionSummary): DaemonSessionSummary => {
      if (optimisticPins.size === 0) return session;
      const entry = optimisticPins.get(getIdentityForSession(session));
      if (!entry || entry.pinned === (session.isPinned === true)) {
        return session;
      }
      const next: DaemonSessionSummary = {
        ...session,
        isPinned: entry.pinned,
      };
      if (entry.pinned) {
        if (entry.pinnedAt !== undefined) next.pinnedAt = entry.pinnedAt;
      } else {
        delete next.pinnedAt;
      }
      return next;
    },
    [optimisticPins, getIdentityForSession],
  );
  // Drop a settled overlay entry once any loaded page carries its row. The
  // store owns the optimistic pin state in the pages themselves
  // (applySessionPinToggle), so a carried row is correct whether the page
  // holds the store-applied toggle or an authoritative refetch — either way
  // the overlay has nothing left to contribute. Carriage is a pin-state
  // question, and churn (patchSession, live-state ticks) recreates page
  // references without touching pin state, so churn can neither drop an
  // entry early nor strand one: the R5-1 entrances keyed on page-reference
  // freshness no longer exist. An entry whose row no loaded page carries
  // stays until it does (or the RPC fails), rendering the row from its
  // snapshot in the pinned section meanwhile.
  useEffect(() => {
    if (optimisticPins.size === 0) return;
    const staleIdentities: string[] = [];
    for (const [identity, entry] of optimisticPins) {
      if (!entry.rpcSettled) continue;
      const carried = pinCatalogPages.some((page) =>
        page?.some(
          (candidate) => getIdentityForSession(candidate) === identity,
        ),
      );
      if (carried) staleIdentities.push(identity);
    }
    if (staleIdentities.length === 0) return;
    setOptimisticPins((previous) => {
      const next = new Map(previous);
      for (const identity of staleIdentities) next.delete(identity);
      return next;
    });
  }, [getIdentityForSession, optimisticPins, pinCatalogPages]);
  const primaryFamilies = useMemo(
    () =>
      orderSessionFamilies(
        sessions.filter((session) =>
          matchesSessionSource(session, selectedSessionSource),
        ),
        sessionSort,
      ),
    [sessions, selectedSessionSource, sessionSort],
  );
  const pinnedSessions = useMemo(() => {
    const byId = new Map<string, DaemonSessionSummary>();
    const addCandidate = (
      session: DaemonSessionSummary,
      options: { requirePinned: boolean },
    ): void => {
      if (!matchesSessionSource(session, selectedSessionSource)) return;
      if (workspaceFilter === 'standalone') return;
      if (isManagedWorkspaceFilter(workspaceFilter)) return;
      // The Live section owns its pins, including pending optimistic updates.
      if (liveWorkspaces.some((ws) => ws.cwd === session.workspaceCwd)) return;
      if (
        workspaceFilter.startsWith('workspace:') &&
        `workspace:${getSessionWorkspaceCwd(session)}` !== workspaceFilter
      )
        return;
      // Rows fetched through the pinned filter stay unless an optimistic
      // unpin flips them; rows merged from other pages must be pinned.
      if (session.isPinned === false) return;
      if (options.requirePinned && session.isPinned !== true) return;
      byId.set(getIdentityForSession(session), session);
    };
    for (const rawSession of [
      ...(includePrimaryWorkspaceSessions ? primaryPinnedSessions : []),
      ...secondaryPinnedSessions,
    ]) {
      addCandidate(applyOptimisticPin(rawSession), { requirePinned: false });
    }
    // The all-sessions pages carry pinned rows and optimistic pins without
    // requiring a separate pinned page refetch when untruncated.
    for (const rawSession of [...primaryFamilies, ...secondaryActiveSessions]) {
      addCandidate(applyOptimisticPin(rawSession), { requirePinned: true });
    }
    // A row pinned from a workspace section that no loaded page carries yet
    // renders from its optimistic snapshot so the pin still feels instant.
    for (const [identity, entry] of optimisticPins) {
      if (!entry.pinned || byId.has(identity)) continue;
      addCandidate(applyOptimisticPin(entry.session), { requirePinned: true });
    }
    return [...byId.values()].sort(comparePinnedSectionSessions);
  }, [
    applyOptimisticPin,
    getIdentityForSession,
    getSessionWorkspaceCwd,
    includePrimaryWorkspaceSessions,
    liveWorkspaces,
    optimisticPins,
    primaryPinnedSessions,
    secondaryActiveSessions,
    selectedSessionSource,
    secondaryPinnedSessions,
    primaryFamilies,
    workspaceFilter,
  ]);
  // Track actual Pinned membership so duplicate rows share one rename form.
  const pinnedSectionIdentities = useMemo(
    () =>
      new Set(pinnedSessions.map((session) => getIdentityForSession(session))),
    [getIdentityForSession, pinnedSessions],
  );
  const isCurrentSession = useCallback(
    (session: DaemonSessionSummary) =>
      currentSessionIdentity === getIdentityForSession(session),
    [currentSessionIdentity, getIdentityForSession],
  );
  const activityEntries = useMemo(
    () =>
      activity.entries.map((entry) => ({
        ...entry,
        session: applyOptimisticPin(entry.session),
        unread:
          !isCurrentSession(entry.session) &&
          completedUnreadIds.has(getIdentityForSession(entry.session)),
      })),
    [
      activity.entries,
      applyOptimisticPin,
      completedUnreadIds,
      getIdentityForSession,
      isCurrentSession,
    ],
  );
  const activityDateEntries = useMemo(
    () =>
      activityEntries.filter(
        (entry) =>
          isActivityEligible(entry, activityPreferences, true) &&
          !entry.session.isPinned &&
          matchesSessionSource(entry.session, selectedSessionSource),
      ),
    [activityEntries, activityPreferences, selectedSessionSource],
  );
  const activityTrackingEntries = useMemo(
    () =>
      activityOpen
        ? activityEntries
        : activityDateMode
          ? activityDateEntries
          : [],
    [activityDateEntries, activityDateMode, activityEntries, activityOpen],
  );
  const activityIdentities = useMemo(
    () =>
      new Set(
        activityTrackingEntries.map(({ session }) =>
          getIdentityForSession(session),
        ),
      ),
    [activityTrackingEntries, getIdentityForSession],
  );
  const markActivityRead = useCallback(
    async (entries: ActivityEntry[]) => {
      setCompletedUnreadIds((current) => {
        const next = new Set(current);
        for (const entry of entries)
          next.delete(getIdentityForSession(entry.session));
        return next.size === current.size ? current : next;
      });
    },
    [getIdentityForSession],
  );
  const previousActivityRunning = useRef<
    | {
        client: typeof workspace.client;
        scope: string;
        running: Map<string, boolean>;
      }
    | undefined
  >(undefined);
  const activityScope = JSON.stringify(liveStateWorkspaceCwds);
  useEffect(() => {
    if (!activityEnabled || !(activityOpen || activityDateMode)) {
      previousActivityRunning.current = undefined;
      return;
    }
    const running = new Map(
      activityTrackingEntries.map(({ session }) => [
        getIdentityForSession(session),
        Boolean(session.hasActivePrompt),
      ]),
    );
    const previous = previousActivityRunning.current;
    previousActivityRunning.current = {
      client: workspace.client,
      scope: activityScope,
      running,
    };
    if (
      previous?.client !== workspace.client ||
      previous.scope !== activityScope
    )
      return;
    setCompletedUnreadIds((current) => {
      const next = new Set(current);
      for (const [identity, isRunning] of running) {
        if (isRunning || identity === currentSessionIdentity)
          next.delete(identity);
        else if (previous.running.get(identity) === true) next.add(identity);
      }
      return next.size === current.size &&
        [...next].every((id) => current.has(id))
        ? current
        : next;
    });
  }, [
    activityEnabled,
    activityDateMode,
    activityOpen,
    activityScope,
    activityTrackingEntries,
    currentSessionIdentity,
    getIdentityForSession,
    workspace.client,
  ]);
  // The metadata-mutation capability, independent of any one menu item, so
  // Bind PR can gate on its own `bindPr` key rather than riding on `rename`.
  const canMutateSessionMetadata = useCallback(
    (session: DaemonSessionSummary) => {
      const scope = resolveSessionWorkspaceScope(session);
      if (isCurrentSession(session) && isMutableSessionScope(scope)) {
        return true;
      }
      return (
        workspaceSessionMetadataEnabled &&
        canUseWorkspaceQualifiedActions(scope)
      );
    },
    [
      canUseWorkspaceQualifiedActions,
      isCurrentSession,
      isMutableSessionScope,
      resolveSessionWorkspaceScope,
      workspaceSessionMetadataEnabled,
    ],
  );
  const canRenameSession = useCallback(
    (session: DaemonSessionSummary) =>
      sessionActionItems.has('rename') && canMutateSessionMetadata(session),
    [canMutateSessionMetadata, sessionActionItems],
  );
  const canShowDeleteSession = useCallback(
    (session: DaemonSessionSummary) =>
      session.sourceType !== 'qwen-live' &&
      sessionActionItems.has('delete') &&
      canUseWorkspaceQualifiedActions(resolveSessionWorkspaceScope(session)),
    [
      canUseWorkspaceQualifiedActions,
      resolveSessionWorkspaceScope,
      sessionActionItems,
    ],
  );
  const canDeleteSession = useCallback(
    (session: DaemonSessionSummary) =>
      // The current session is deletable too (issue #12619), but deleting the
      // session the client is attached to tears its runtime down, so it is
      // only offered once nothing is running. Background work blocks any row:
      // single-session delete does not pass `requireIdle`, so it would kill
      // work the row advertises, and the Session Overview card already refuses
      // it.
      !sessionBlocksDelete(session, isCurrentSession(session)) &&
      canShowDeleteSession(session),
    [canShowDeleteSession, isCurrentSession],
  );
  const canOrganizeSession = useCallback(
    (session: DaemonSessionSummary, item: 'pin' | 'group') =>
      organizationEnabled &&
      sessionActionItems.has(item) &&
      canUseOrganizationActions(resolveSessionWorkspaceScope(session)),
    [
      canUseOrganizationActions,
      organizationEnabled,
      resolveSessionWorkspaceScope,
      sessionActionItems,
    ],
  );
  const resolveWorkspaceScope = useCallback(
    (workspaceCwd?: string) =>
      resolveSessionWorkspaceScope({
        sessionId: '',
        workspaceCwd,
      } as DaemonSessionSummary),
    [resolveSessionWorkspaceScope],
  );
  const canOrganizeWorkspace = useCallback(
    (workspaceCwd?: string) =>
      organizationEnabled &&
      sessionActionItems.has('group') &&
      canUseOrganizationActions(resolveWorkspaceScope(workspaceCwd)),
    [
      canUseOrganizationActions,
      organizationEnabled,
      resolveWorkspaceScope,
      sessionActionItems,
    ],
  );
  const groupAssignmentPolicyRef = useRef<{
    canOrganizeSession: typeof canOrganizeSession;
    getSessionWorkspaceActions: typeof getSessionWorkspaceActions;
    resolveWorkspaceScope: typeof resolveWorkspaceScope;
  } | null>(null);
  groupAssignmentPolicyRef.current = {
    canOrganizeSession,
    getSessionWorkspaceActions,
    resolveWorkspaceScope,
  };
  const canMutateSessionArchive = useCallback(
    (session: DaemonSessionSummary) => {
      const scope = resolveSessionWorkspaceScope(session);
      if (scope.kind === 'unknown' || scope.kind === 'untrusted') return false;
      return (
        sessionArchiveEnabled &&
        (scope.kind === 'primary' || workspaceQualifiedRestCoreEnabled)
      );
    },
    [
      resolveSessionWorkspaceScope,
      sessionArchiveEnabled,
      workspaceQualifiedRestCoreEnabled,
    ],
  );
  // Archived and Live sessions stay where they are; worktree sessions require
  // `session_move_worktree_v1`. The daemon refuses the rest of its unsupported
  // cases with a reason the dialog shows.
  const getMoveTargets = useCallback(
    (session: DaemonSessionSummary) => {
      if (
        lockedWorkspaceCwd ||
        !sessionMoveEnabled ||
        !sessionActionItems.has('move')
      ) {
        return [];
      }
      const scope = resolveSessionWorkspaceScope(session);
      if (scope.kind === 'unknown' || scope.kind === 'untrusted') return [];
      return getMoveTargetsForSession(session, {
        features: connection.capabilities?.features,
        workspaces,
        lockedWorkspaceCwd,
        fallbackWorkspaceCwd: scope.cwd,
      });
    },
    [
      connection.capabilities?.features,
      lockedWorkspaceCwd,
      resolveSessionWorkspaceScope,
      sessionActionItems,
      sessionMoveEnabled,
      workspaces,
    ],
  );
  const getActiveExportScope = useCallback(
    (session: DaemonSessionSummary) => {
      const scope = resolveSessionWorkspaceScope(session);
      if (scope.kind === 'primary' && canExportSessions) {
        return scope;
      }
      if (scope.kind === 'locked' && canExportWorkspaceSessions) {
        return scope;
      }
      return undefined;
    },
    [
      canExportSessions,
      canExportWorkspaceSessions,
      resolveSessionWorkspaceScope,
    ],
  );
  const getArchivedExportWorkspaceCwd = useCallback(
    (session: DaemonSessionSummary) => {
      const scope = resolveSessionWorkspaceScope(session);
      return canExportArchivedSessions &&
        scope.kind !== 'unknown' &&
        scope.kind !== 'untrusted'
        ? scope.cwd
        : undefined;
    },
    [canExportArchivedSessions, resolveSessionWorkspaceScope],
  );
  const hasArchiveIdleGuard = Boolean(
    connection.capabilities?.features?.includes('session_archive_idle_guard'),
  );
  const hasDeleteIdleGuard = Boolean(
    connection.capabilities?.features?.includes('session_delete_idle_guard'),
  );
  const hasDeleteIncludeChildren = Boolean(
    connection.capabilities?.features?.includes(
      'session_delete_include_children',
    ),
  );
  const canBulkDeleteSession = useCallback(
    (session: DaemonSessionSummary) =>
      hasDeleteIdleGuard &&
      !hasLiveWork(session) &&
      session.activeWorkState !== 'unknown' &&
      session.activeWorkState !== 'unsupported' &&
      canDeleteSession(session),
    [canDeleteSession, hasDeleteIdleGuard],
  );
  const canArchiveSession = useCallback(
    (session: DaemonSessionSummary) =>
      session.sourceType !== 'qwen-live' &&
      sessionActionItems.has('archive') &&
      !isCurrentSession(session) &&
      !hasLiveWork(session) &&
      canMutateSessionArchive(session),
    [canMutateSessionArchive, isCurrentSession, sessionActionItems],
  );
  const isSessionSelectable = useCallback(
    (session: DaemonSessionSummary) =>
      canArchiveSession(session) ||
      canOrganizeSession(session, 'pin') ||
      canBulkDeleteSession(session) ||
      (!hasLiveWork(session) && getMoveTargets(session).length > 0),
    [
      canArchiveSession,
      canBulkDeleteSession,
      canOrganizeSession,
      getMoveTargets,
    ],
  );
  const canUnarchiveSession = useCallback(
    (session: DaemonSessionSummary) =>
      sessionActionItems.has('archive') && canMutateSessionArchive(session),
    [canMutateSessionArchive, sessionActionItems],
  );

  const removeArchivedExtraSessions = useCallback(
    (cwd: string, ids: readonly string[]) => {
      setArchivedExtraPagesByCwd((current) => {
        const page = current[cwd];
        if (!page) return current;
        const removed = new Set(ids);
        const sessions = page.sessions.filter(
          (session) => !removed.has(session.sessionId),
        );
        return sessions.length === page.sessions.length
          ? current
          : { ...current, [cwd]: { ...page, sessions } };
      });
    },
    [],
  );
  const renameArchivedExtraSession = useCallback(
    (targetIdentity: string, nextDisplayName: string) => {
      setArchivedExtraPagesByCwd((current) => {
        let changed = false;
        const next: Record<string, ArchivedExtraPageState> = {};
        for (const [cwd, entry] of Object.entries(current)) {
          const updated = entry.sessions.map((candidate) => {
            if (getIdentityForSession(candidate) !== targetIdentity) {
              return candidate;
            }
            changed = true;
            return { ...candidate, displayName: nextDisplayName };
          });
          next[cwd] =
            updated === entry.sessions
              ? entry
              : { ...entry, sessions: updated };
        }
        return changed ? next : current;
      });
    },
    [getIdentityForSession],
  );

  const allArchivedSessions = useMemo(() => {
    if (!showLocalArchived) return [];
    const byIdentity = new Map<string, DaemonSessionSummary>();
    for (const session of [
      ...(archivedIncludePrimaryWorkspaceSessions ? archivedSessions : []),
      ...secondaryArchivedSessions,
      ...Object.values(archivedExtraPagesByCwd).flatMap(
        (entry) => entry.sessions,
      ),
    ]) {
      if (!matchesSessionSource(session, archiveSourceType)) continue;
      byIdentity.set(getIdentityForSession(session), session);
    }
    return [...byIdentity.values()];
  }, [
    archivedExtraPagesByCwd,
    archivedIncludePrimaryWorkspaceSessions,
    archivedSessions,
    archiveSourceType,
    getIdentityForSession,
    secondaryArchivedSessions,
    showLocalArchived,
  ]);
  const deleteChildren = useSidebarDeleteChildren({
    deleteCandidate,
    bulkDeleteSessions: bulkDeleteCandidate?.sessions,
    primarySessions: sessions,
    archivedSessions: allArchivedSessions,
    secondaryQueries: secondaryActiveQueries,
    secondarySnapshots: secondaryActiveSnapshots,
    extraPages: pinCatalogPages,
    primaryWorkspaceCwd,
    client: workspace.client,
    resolveSessionWorkspaceScope,
    isCurrentSession,
    canDeleteDescendant: hasDeleteIncludeChildren
      ? canDeleteSession
      : canBulkDeleteSession,
    canDeleteBulkDescendant: canBulkDeleteSession,
    probeEnabled: hasDeleteIncludeChildren,
  });
  const effectiveArchivedLoading = Boolean(
    showLocalArchived &&
      ((archivedIncludePrimaryWorkspaceSessions && archivedLoading) ||
        secondaryArchivedLoading),
  );
  const effectiveArchivedError = Boolean(
    showLocalArchived &&
      ((archivedIncludePrimaryWorkspaceSessions && Boolean(archivedError)) ||
        secondaryArchivedError),
  );

  const qwenCodeVersion = connection.capabilities?.qwenCodeVersion || '';
  // Numeric releases render as "v1.2.3"; a non-semver fallback such as
  // "unknown" is shown as-is so we never produce a bogus "vunknown".
  const versionLabel = qwenCodeVersion
    ? /^\d/.test(qwenCodeVersion)
      ? `v${qwenCodeVersion}`
      : qwenCodeVersion
    : '';
  // Keep action buttons compact; the version and update share a separate row.
  const footerCompact =
    !collapsed && sidebarWidth < SIDEBAR_FOOTER_COMPACT_WIDTH;
  const newSessionDisabled = creatingSession || overloadPaused;
  const effectiveFastModelDiagnostic =
    fastModelDiagnostic?.state === 'invalid' && onOpenFastModelSettings
      ? fastModelDiagnostic
      : undefined;
  const sidebarResources = resolveSidebarResourceSummary({
    overloadPaused,
    diskSpace,
    fastModelDiagnostic: effectiveFastModelDiagnostic,
    hostMemory,
    loadAdmission,
    showResourceStrip: showResourceStrip && !homeHidden,
    language,
  });
  const renderHealthStrips = (compactRail = false) => (
    <SidebarHealthStrips
      overloadPaused={overloadPaused}
      overloadLabel={t('sidebar.overloadPaused')}
      overloadDetail={overloadDetail}
      onInspectOverload={() =>
        openNavigation(onInspectOverload ?? onOpenDaemonStatus)
      }
      loadAdmission={loadAdmission}
      hostMemory={hostMemory}
      diskSpace={diskSpace}
      fastModelDiagnostic={effectiveFastModelDiagnostic}
      onOpenFastModelSettings={
        onOpenFastModelSettings
          ? () => openNavigation(onOpenFastModelSettings)
          : undefined
      }
      onInspectDiskSpace={() =>
        openNavigation(onInspectDiskSpace ?? onOpenDaemonStatus)
      }
      showResourceStrip={showResourceStrip && !homeHidden}
      language={language}
      compactRail={compactRail}
      showLabel={!compactRail && (!collapsed || homePreviewOpen)}
      styles={styles}
    />
  );

  useEffect(() => {
    if (!currentSessionId) return;
    const activeWorkspace =
      displayedWorkspaces.find(
        (entry) => entry.cwd === connection.workspaceCwd,
      ) ??
      (displayedWorkspaces.length === 1 && displayedWorkspaces[0]?.primary
        ? displayedWorkspaces[0]
        : undefined);
    if (!activeWorkspace) return;
    const contextKey = `session:${currentSessionId}:${activeWorkspace.id}`;
    if (autoOpenedContextRef.current === contextKey) return;
    autoOpenedContextRef.current = contextKey;
    if (!hasWorkspaceExpansionPreference('projects')) {
      setProjectsExpanded(true);
    }
    if (activeWorkspace.primary) {
      if (!hasWorkspaceExpansionPreference(primaryWorkspaceExpansionId)) {
        setProjectExpanded(true);
      }
    } else if (!hasWorkspaceExpansionPreference(activeWorkspace.id)) {
      setAutoExpandWorkspace({ id: activeWorkspace.id, key: contextKey });
    }
  }, [
    connection.workspaceCwd,
    currentSessionId,
    displayedWorkspaces,
    primaryWorkspaceExpansionId,
  ]);

  useEffect(() => {
    if (currentSessionId || selectedWorkspaceCwd !== undefined) {
      return;
    }
    if (!workspace.capabilities) return;
    const connectedWorkspace = workspaces.find(
      (entry) => entry.cwd === connection.workspaceCwd,
    );
    const contextKey = `new:${connectedWorkspace?.id ?? 'primary'}`;
    if (autoOpenedContextRef.current === contextKey) return;
    autoOpenedContextRef.current = contextKey;
    if (!hasWorkspaceExpansionPreference('projects')) {
      setProjectsExpanded(true);
    }
    if (connectedWorkspace && !connectedWorkspace.primary) {
      if (!hasWorkspaceExpansionPreference(connectedWorkspace.id)) {
        setAutoExpandWorkspace({
          id: connectedWorkspace.id,
          key: contextKey,
        });
      }
      onSelectWorkspace?.(connectedWorkspace.cwd);
      return;
    }
    if (!hasWorkspaceExpansionPreference(primaryWorkspaceExpansionId)) {
      setProjectExpanded(true);
    }
  }, [
    connection.workspaceCwd,
    currentSessionId,
    onSelectWorkspace,
    primaryWorkspaceExpansionId,
    selectedWorkspaceCwd,
    workspace.capabilities,
    workspaces,
  ]);

  const setSessionBusy = useCallback(
    (sessionId: string, busy: boolean, workspaceCwd?: string) => {
      const identity = getSessionIdentity(
        sessionId,
        workspaceCwd || primaryWorkspaceCwd,
      );
      const next = new Set(busySessionIdsRef.current);
      if (busy) {
        next.add(identity);
      } else {
        next.delete(identity);
      }
      busySessionIdsRef.current = next;
      setBusySessionIds(next);
    },
    [primaryWorkspaceCwd],
  );

  const getBranchAction = useBranchSessionAction({
    workspaceCwd: branchWorkspaceCwd,
    catalogCwd: catalogQuery?.workspaceCwd,
    sessions,
    pinnedSessions: primaryPinnedSessions,
    getIdentity: getIdentityForSession,
    busyIds: busySessionIds,
    busyIdsRef: busySessionIdsRef,
    transitioning: sessionTransitioning,
    setBusy: setSessionBusy,
    onBranch: onBranchSession,
    onError,
  });

  const reloadGroups = useCallback(async () => {
    if (!organizationEnabled || channelGroupingEnabled) {
      setGroups([]);
      setMenuGroups([]);
      setMenuGroupsWorkspaceCwd(undefined);
      setColorOptions([]);
      setGroupsCatalogReady(true);
      return;
    }
    if (primaryWorkspaceLiveStateGroupsEnabled) return;
    try {
      const catalog = await workspaceActions.listSessionGroups();
      setGroups(catalog.groups);
      if (!groupMenuOpenRef.current) {
        setMenuGroups(catalog.groups);
        setMenuGroupsWorkspaceCwd(primaryWorkspaceCwd);
        setColorOptions(catalog.colorOptions);
      }
      // Empty catalogs still settle the latch — sessions/groups hydrate on
      // independent requests, so readiness cannot wait for a non-empty list.
      // Failures must not settle it (see sessionsCatalogReady above).
      setGroupsCatalogReady(true);
    } catch (err) {
      onError(err, t('sidebar.groupsLoadFailed'));
    }
  }, [
    channelGroupingEnabled,
    onError,
    organizationEnabled,
    primaryWorkspaceLiveStateGroupsEnabled,
    primaryWorkspaceCwd,
    t,
    workspaceActions,
  ]);

  useEffect(() => {
    if (!organizationEnabled || channelGroupingEnabled) {
      setGroups([]);
      setMenuGroups([]);
      setMenuGroupsWorkspaceCwd(undefined);
      setColorOptions([]);
      setGroupsCatalogReady(true);
      return;
    }
    if (!includePrimaryWorkspaceSessions) {
      setGroups([]);
      setMenuGroups([]);
      setMenuGroupsWorkspaceCwd(undefined);
      setColorOptions([]);
      setGroupsCatalogReady(true);
      return;
    }
    if (primaryWorkspaceLiveStateGroupsEnabled) {
      setGroupsCatalogReady(false);
      if (!primaryLiveStateGroupCatalog) return;
      setGroups(primaryLiveStateGroupCatalog.groups);
      // The open group menu may be anchored to a session from a different
      // workspace (openGroupMenuFromAnchor loads menuGroups from the
      // session's own workspace) — don't clobber it with the primary
      // workspace's catalog on every reconcile.
      if (!groupMenuOpenRef.current) {
        setMenuGroups(primaryLiveStateGroupCatalog.groups);
        setMenuGroupsWorkspaceCwd(primaryWorkspaceCwd);
        setColorOptions(primaryLiveStateGroupCatalog.colorOptions);
      }
      setGroupsCatalogReady(true);
      return;
    }
    setGroupsCatalogReady(false);
    void reloadGroups();
  }, [
    includePrimaryWorkspaceSessions,
    channelGroupingEnabled,
    organizationEnabled,
    primaryLiveStateGroupCatalog,
    primaryWorkspaceCwd,
    reloadGroups,
    primaryWorkspaceLiveStateGroupsEnabled,
  ]);

  const closeGroupMenu = useCallback(() => {
    setGroupMenu(null);
    groupMenu?.returnFocus?.focus();
  }, [groupMenu]);

  useEffect(() => {
    if (!groupMenu) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (groupMenuRef.current?.contains(event.target as Node)) return;
      setGroupMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (groupMenuRef.current?.contains(document.activeElement)) {
        closeGroupMenu();
      } else {
        setGroupMenu(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closeGroupMenu, groupMenu]);

  useEffect(() => {
    if (!groupMenu) return;
    const animationFrame = window.requestAnimationFrame(() => {
      focusGroupMenuSelection();
    });
    return () => window.cancelAnimationFrame(animationFrame);
  }, [focusGroupMenuSelection, groupMenu]);

  const handleGroupMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const items = Array.from(
        groupMenuRef.current?.querySelectorAll<HTMLButtonElement>(
          'button:not(:disabled)',
        ) ?? [],
      );
      if (items.length === 0) return;
      const activeIndex = items.indexOf(
        document.activeElement as HTMLButtonElement,
      );
      const currentIndex = activeIndex >= 0 ? activeIndex : -1;
      let nextIndex: number | undefined;
      if (event.key === 'ArrowDown') {
        nextIndex = (currentIndex + 1) % items.length;
      } else if (event.key === 'ArrowUp') {
        nextIndex = (currentIndex - 1 + items.length) % items.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = items.length - 1;
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeGroupMenu();
        return;
      }
      if (nextIndex === undefined) return;
      event.preventDefault();
      items[nextIndex]?.focus();
    },
    [closeGroupMenu],
  );

  const hasRunningSession = useMemo(
    () =>
      sessions.some(
        (session) =>
          session.hasActivePrompt || session.activeWorkState === 'active',
      ),
    [sessions],
  );
  const statusSessions = useMemo(() => {
    const byIdentity = new Map<string, DaemonSessionSummary>();
    // Secondary status is loaded and polled only while the status surface
    // is hidden; with the Home column visible the retained catalog page
    // stops refreshing. Folding it in here would paint approvals/questions
    // the daemon may already have resolved, on both rail render sites at
    // once (the dot and the accessible name). Only a contribution that is
    // actively refreshed may certify. On live-state daemons the secondary
    // catalog path is unloaded regardless, so nothing fresh is hidden.
    const eligibleSecondarySessions = secondaryStatusQueriesActive
      ? secondaryActiveSessions
      : [];
    for (const session of [...sessions, ...eligibleSecondarySessions]) {
      byIdentity.set(getIdentityForSession(session), session);
    }
    if (activityEnabled && (activityOpen || activityDateMode)) {
      for (const entry of activityTrackingEntries) {
        byIdentity.set(getIdentityForSession(entry.session), entry.session);
      }
    }
    return [...byIdentity.values()];
  }, [
    getIdentityForSession,
    secondaryActiveSessions,
    secondaryStatusQueriesActive,
    sessions,
    activityEnabled,
    activityDateMode,
    activityOpen,
    activityTrackingEntries,
  ]);
  const collapsedSessionStatus = useMemo(() => {
    if (statusSessions.some((session) => session.isWaitingForPermission)) {
      return 'approval' as const;
    }
    if (statusSessions.some((session) => session.isWaitingForUserQuestion)) {
      return 'question' as const;
    }
    if (
      statusSessions.some((session) =>
        completedUnreadIds.has(getIdentityForSession(session)),
      )
    ) {
      return 'completed' as const;
    }
    return undefined;
  }, [completedUnreadIds, getIdentityForSession, statusSessions]);
  const eventInboxAttentionCount = useEventInboxBadgeAttentionCount({
    client: workspace.client,
    enabled: eventInboxNavigationEnabled,
    workspaces:
      providedWorkspaces ??
      connection.capabilities?.workspaces ??
      workspace.capabilities?.workspaces,
    workspaceCwds: eventInboxWorkspaceCwds,
    sessions: statusSessions,
    standaloneSessions: standaloneAttention.sessions,
    daemonIssues: daemonIssues ?? [],
    prWatchNeedsHumanCount: prWatchSummary?.needsHumanCount ?? 0,
  });
  const collapsedSessionStatusLabel = collapsedSessionStatus
    ? t(
        collapsedSessionStatus === 'approval'
          ? 'sidebar.waitingForApproval'
          : collapsedSessionStatus === 'question'
            ? 'sidebar.userInputNeeded'
            : 'sidebar.completedUnread',
      )
    : undefined;
  const sessionPollInterval =
    projectExpanded || hasRunningSession || selectedSessionSource === 'channel'
      ? (hasRunningSession || selectedSessionSource === 'channel') && !error
        ? ACTIVE_SESSION_POLL_INTERVAL_MS
        : IDLE_SESSION_POLL_INTERVAL_MS
      : undefined;
  useSessionCatalogPolling(
    workspace.client,
    includePrimaryWorkspaceSessions ? catalogQuery : undefined,
    sessionCatalogRequestsEnabled && !primaryWorkspaceSessionLiveStateEnabled
      ? sessionPollInterval
      : undefined,
  );
  // Channel grouping rides the session poll cadence: instances added or
  // removed while the channel source is active must reach the grouping logic
  // without a source switch.
  const channelCatalogPollInFlightRef = useRef<object | undefined>(undefined);
  // Stop the old interval at commit when its workspace or trust changes.
  useLayoutEffect(() => {
    if (!daemonAvailable || !channelCatalogEnabled) return;
    // Back off on the channels hook's OWN failures too — a persistently
    // failing channels endpoint must not be re-requested every 2s.
    const pollInterval =
      !error && !channelCatalogError
        ? ACTIVE_SESSION_POLL_INTERVAL_MS
        : IDLE_SESSION_POLL_INTERVAL_MS;
    const intervalId = window.setInterval(() => {
      if (
        document.hidden ||
        channelCatalogPollInFlightRef.current === channelCatalogScope
      )
        return;
      channelCatalogPollInFlightRef.current = channelCatalogScope;
      void reloadChannelCatalog().finally(() => {
        if (channelCatalogPollInFlightRef.current === channelCatalogScope) {
          channelCatalogPollInFlightRef.current = undefined;
        }
      });
    }, pollInterval);
    return () => window.clearInterval(intervalId);
  }, [
    daemonAvailable,
    channelCatalogError,
    channelCatalogEnabled,
    channelCatalogScope,
    error,
    reloadChannelCatalog,
  ]);

  useEffect(() => {
    if (lastTrackedSessionSourceRef.current !== sessionSource) {
      lastTrackedSessionSourceRef.current = sessionSource;
      return;
    }
    if (loading || error) return;

    const runningBySessionId = new Map(
      sessions
        .filter(
          (session) =>
            matchesSessionSource(session, selectedSessionSource) &&
            !activityIdentities.has(getIdentityForSession(session)),
        )
        .map((session) => [
          getIdentityForSession(session),
          Boolean(session.hasActivePrompt),
        ]),
    );
    const previousRunningBySessionId =
      previousRunningBySourceRef.current[sessionSource];
    previousRunningBySourceRef.current[sessionSource] = runningBySessionId;
    if (previousRunningBySessionId === null) return;

    setCompletedUnreadIds((current) => {
      const next = new Set(current);
      let changed = false;

      for (const [sessionIdentity, wasRunning] of previousRunningBySessionId) {
        const isRunning = runningBySessionId.get(sessionIdentity);
        if (
          wasRunning &&
          isRunning === false &&
          sessionIdentity !== currentSessionIdentity &&
          !next.has(sessionIdentity)
        ) {
          next.add(sessionIdentity);
          changed = true;
        }
      }

      for (const sessionIdentity of next) {
        if (activityIdentities.has(sessionIdentity)) continue;
        if (
          sessionIdentity === currentSessionIdentity ||
          (previousRunningBySessionId.has(sessionIdentity) &&
            (!runningBySessionId.has(sessionIdentity) ||
              runningBySessionId.get(sessionIdentity)))
        ) {
          next.delete(sessionIdentity);
          changed = true;
        }
      }

      return changed ? next : current;
    });
  }, [
    currentSessionIdentity,
    activityIdentities,
    error,
    getIdentityForSession,
    loading,
    selectedSessionSource,
    sessionSource,
    sessions,
  ]);

  // A page the store kept from before the visible window is not refetched
  // on re-subscription, so it must never become the tracker baseline: the
  // diff below would measure completions against pre-visible rows and
  // repaint a watched completion as unread on the next poll.
  const hiddenSinceRef = useRef(0);
  // The closed-Activity freshness boundary needs its own clock: hiddenSinceRef
  // only advances on a visible→hidden transition, so a sidebar that mounts
  // collapsed never stamps it. Stamp the hidden→visible transition instead so
  // the first open after a hidden mount still rejects pre-visible retained pages.
  const attentionVisibleSinceRef = useRef(0);
  const previousStatusSurfaceHiddenRef = useRef(statusSurfaceHidden);
  if (statusSurfaceHidden && !previousStatusSurfaceHiddenRef.current) {
    hiddenSinceRef.current = Date.now();
  }
  if (!statusSurfaceHidden && previousStatusSurfaceHiddenRef.current) {
    attentionVisibleSinceRef.current = Date.now();
    getSessionCatalogStore(workspace.client).noteStatusSurfaceVisible(
      attentionVisibleSinceRef.current,
    );
  }
  previousStatusSurfaceHiddenRef.current = statusSurfaceHidden;

  useEffect(() => {
    if (!statusSurfaceHidden) {
      // The secondary queries only run while the surface is hidden, so the
      // baseline would otherwise freeze at its last hidden snapshot: a
      // completion the user watched while the Home column is visible would be
      // compared against that frozen running snapshot on the next hidden
      // cycle and repainted as an unread completion. Nulling the baseline
      // makes the first hidden cycle after a visible period baseline-only.
      previousSecondaryRunningBySourceRef.current[sessionSource] = null;
      return;
    }
    if (
      secondaryActiveSnapshots.length !== secondaryActiveQueries.length ||
      secondaryActiveSnapshots.some((snapshot) => {
        if (snapshot.loading || snapshot.error) return true;
        // An unstamped or pre-hidden snapshot is not fresh yet: the store's
        // retained page skips refetch on re-subscription, and the first new
        // data only arrives with the armed poll.
        return (snapshot.updatedAt ?? 0) < hiddenSinceRef.current;
      })
    ) {
      return;
    }
    const runningBySessionId = new Map(
      secondaryActiveSessions
        .filter(
          (session) =>
            matchesSessionSource(session, selectedSessionSource) &&
            !activityIdentities.has(getIdentityForSession(session)),
        )
        .map((session) => [
          getIdentityForSession(session),
          Boolean(session.hasActivePrompt),
        ]),
    );
    const previousRunningBySessionId =
      previousSecondaryRunningBySourceRef.current[sessionSource];
    previousSecondaryRunningBySourceRef.current[sessionSource] =
      runningBySessionId;
    if (previousRunningBySessionId === null) return;

    setCompletedUnreadIds((current) => {
      const next = new Set(current);
      let changed = false;
      for (const [sessionIdentity, wasRunning] of previousRunningBySessionId) {
        if (activityIdentities.has(sessionIdentity)) continue;
        const isRunning = runningBySessionId.get(sessionIdentity);
        if (
          wasRunning &&
          isRunning === false &&
          sessionIdentity !== currentSessionIdentity &&
          !next.has(sessionIdentity)
        ) {
          next.add(sessionIdentity);
          changed = true;
        } else if (
          next.has(sessionIdentity) &&
          (sessionIdentity === currentSessionIdentity ||
            !runningBySessionId.has(sessionIdentity) ||
            isRunning)
        ) {
          next.delete(sessionIdentity);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [
    statusSurfaceHidden,
    activityIdentities,
    currentSessionIdentity,
    getIdentityForSession,
    secondaryActiveQueries.length,
    secondaryActiveSessions,
    secondaryActiveSnapshots,
    selectedSessionSource,
    sessionSource,
  ]);

  const reconcileRemovedWorkspace = useCallback(
    async (removed: DaemonWorkspaceCapability) => {
      if (!sidebarMountedRef.current) return;
      if (selectedWorkspaceCwd === removed.cwd) {
        onSelectWorkspace?.(undefined);
      }
      sessionCatalogController.invalidateWorkspace(removed.cwd);
      setWorkspaceSessionsReloadToken((token) => token + 1);
      try {
        await workspace.refreshCapabilities?.();
      } catch {
        // The mutation already converged; a later refresh will reconcile.
      }
      if (!sidebarMountedRef.current) return;
      void reload().catch(() => undefined);
      void reloadArchived().catch(() => undefined);
    },
    [
      onSelectWorkspace,
      reload,
      reloadArchived,
      selectedWorkspaceCwd,
      sessionCatalogController,
      workspace,
    ],
  );

  const workspaceRemoval = useWorkspaceRemoval({
    removeWorkspace: (workspaceId, options) =>
      workspaceActions.removeWorkspace(workspaceId, options),
    onRemoved: reconcileRemovedWorkspace,
    onError,
    errorMessage: t('sidebar.removeWorkspaceError'),
    onWarning: (message) =>
      onWarning ? onWarning(message) : onError(new Error(message), message),
    discoveryRecordWarningMessage: t(
      'sidebar.removeWorkspaceDiscoveryRecordWarning',
    ),
    // The forced retry cannot target the workspace the active session lives
    // in; the dialog explains and disables it, the hook enforces it against
    // a stale click.
    blockForce: (candidate) =>
      Boolean(connection.sessionId) &&
      connection.workspaceCwd === candidate.cwd,
  });

  const workspaceTrustGrant = useWorkspaceTrustGrant({
    client: workspace.client,
    workspaces,
    refreshCapabilities: workspace.refreshCapabilities,
    onError,
    errorMessage: t('workspacesOverview.trustFailed'),
  });

  const requestWorkspaceRename = useCallback(
    (candidate: DaemonWorkspaceCapability) => {
      if (workspaceRenameSubmitting) return;
      setWorkspaceRenameCandidate(candidate);
    },
    [workspaceRenameSubmitting],
  );

  const confirmWorkspaceRename = useCallback(
    async (displayName: string | null) => {
      const candidate = workspaceRenameCandidate;
      if (!candidate || workspaceRenameSubmitting) return;
      setWorkspaceRenameSubmitting(true);
      try {
        await workspaceActions.updateWorkspace(candidate.id, { displayName });
        setWorkspaceRenameCandidate(null);
      } catch (error) {
        onError(error, t('sidebar.renameWorkspaceFailed'));
        return;
      } finally {
        setWorkspaceRenameSubmitting(false);
      }
      // The row label reads the capabilities list; refresh so the new name
      // shows without waiting for the next connection tick. The rename has
      // already converged, so a failed refresh is not a rename failure — a
      // later poll tick reconciles the label.
      try {
        await workspace.refreshCapabilities?.();
      } catch {
        // Reconciled by the next capabilities refresh.
      }
    },
    [
      onError,
      t,
      workspace,
      workspaceActions,
      workspaceRenameCandidate,
      workspaceRenameSubmitting,
    ],
  );

  const copyWorkspacePath = useCallback(
    (candidate: DaemonWorkspaceCapability) => {
      void writeClipboardText(candidate.ssh?.directory ?? candidate.cwd).catch(
        (error: unknown) => {
          onError(error, t('sidebar.copyWorkspacePathFailed'));
        },
      );
    },
    [onError, t],
  );

  const openWorkspaceFolderLocally = useCallback(
    async (cwd: string): Promise<void> => {
      try {
        await workspace.client.workspaceByCwd(cwd).openLocally();
      } catch (error) {
        onError(error, t('sidebar.openWorkspaceFolderFailed'));
        // Rethrow so the hover popover keeps its idle icon on a failure the
        // toast already reported.
        throw error;
      }
    },
    [onError, t, workspace.client],
  );

  const openWorkspaceTerminalLocally = useCallback(
    async (cwd: string): Promise<void> => {
      try {
        await workspace.client.workspaceByCwd(cwd).openTerminalLocally();
      } catch (error) {
        onError(error, t('sidebar.openWorkspaceTerminalFailed'));
        throw error;
      }
    },
    [onError, t, workspace.client],
  );

  const reloadWorkspaceRuntime = useCallback(
    (candidate: DaemonWorkspaceCapability) => {
      // Deferred so a client without the reload method (older SDK) reports
      // through onError instead of throwing out of the menu handler.
      void Promise.resolve()
        .then(() => workspace.client.workspaceByCwd(candidate.cwd).reload())
        .then(() => {
          // A reload re-reads settings and may restart the child; refetch the
          // per-workspace lists and chips instead of waiting a poll interval.
          setWorkspaceSessionsReloadToken((token) => token + 1);
        })
        .catch((error: unknown) => {
          onError(error, t('sidebar.reloadWorkspaceFailed'));
        });
    },
    [onError, t, workspace.client],
  );

  const handleNewSession = useCallback(
    (workspaceCwd?: string) => {
      runNavigationWithGuard(() => {
        if (creatingSessionRef.current) return;
        if (overloadPaused) {
          if (onOverloadRefused) {
            onOverloadRefused();
          } else {
            onError(
              new Error(t('sidebar.overloadPaused')),
              t('sidebar.overloadPaused'),
            );
          }
          return;
        }

        creatingSessionRef.current = true;
        setCreatingSession(true);
        void (async () => {
          try {
            const created = await onNewSession(workspaceCwd);
            if (created && sessionContent === undefined) {
              bumpWorkspaceReload();
              const ownerCwd = workspaceCwd ?? primaryWorkspaceCwd;
              if (ownerCwd) {
                sessionCatalogController.refreshWorkspace(ownerCwd);
              }
            }
          } catch (err) {
            if (!isAbortError(err)) {
              onError(err, t('sidebar.newSessionFailed'));
            }
          } finally {
            creatingSessionRef.current = false;
            setCreatingSession(false);
          }
        })();
      });
    },
    [
      bumpWorkspaceReload,
      onError,
      onOverloadRefused,
      onNewSession,
      overloadPaused,
      primaryWorkspaceCwd,
      sessionCatalogController,
      sessionContent,
      t,
    ],
  );

  // Same re-entrancy guard, busy state and catalog invalidation as a plain
  // new task; only the creation callback differs.
  const handleNewWorktreeSession = useCallback(
    (workspaceCwd?: string) => {
      runNavigationWithGuard(() => {
        if (!onNewWorktreeSession || creatingSessionRef.current) return;
        if (overloadPaused) {
          if (onOverloadRefused) {
            onOverloadRefused();
          } else {
            onError(
              new Error(t('sidebar.overloadPaused')),
              t('sidebar.overloadPaused'),
            );
          }
          return;
        }

        creatingSessionRef.current = true;
        setCreatingSession(true);
        void (async () => {
          try {
            const created = await onNewWorktreeSession(workspaceCwd);
            if (created) {
              bumpWorkspaceReload();
              const ownerCwd = workspaceCwd ?? primaryWorkspaceCwd;
              if (ownerCwd) {
                sessionCatalogController.refreshWorkspace(ownerCwd);
              }
            }
          } catch (err) {
            if (!isAbortError(err)) {
              onError(err, t('sidebar.newSessionFailed'));
            }
          } finally {
            creatingSessionRef.current = false;
            setCreatingSession(false);
          }
        })();
      });
    },
    [
      bumpWorkspaceReload,
      onError,
      onOverloadRefused,
      onNewWorktreeSession,
      overloadPaused,
      primaryWorkspaceCwd,
      sessionCatalogController,
      t,
    ],
  );

  const handleLoadSession = useCallback(
    (
      sessionId: string,
      workspaceCwd?: string,
      artifactCount?: number,
      historyMode?: 'replace',
      approvedNavigation?: boolean,
    ) => {
      const sessionIdentity = getSessionIdentity(
        sessionId,
        workspaceCwd || primaryWorkspaceCwd,
      );
      if (sessionIdentity === currentSessionIdentity) {
        if (approvedNavigation) onSelectCurrentSession?.();
        else runNavigationWithGuard(() => onSelectCurrentSession?.());
        return;
      }
      if (busySessionIdsRef.current.has(sessionIdentity)) return;
      const beginLoad = () => {
        setCompletedUnreadIds((current) => {
          if (!current.has(sessionIdentity)) return current;
          const next = new Set(current);
          next.delete(sessionIdentity);
          return next;
        });
        setSessionBusy(sessionId, true, workspaceCwd);
        void (async () => {
          try {
            // Keep the two-argument call shape when no count is known.
            if (historyMode) {
              await onLoadSession(
                sessionId,
                workspaceCwd,
                artifactCount,
                historyMode,
              );
            } else if (artifactCount !== undefined) {
              await onLoadSession(sessionId, workspaceCwd, artifactCount);
            } else {
              await onLoadSession(sessionId, workspaceCwd);
            }
          } catch (err) {
            if (isPermanentlyMissingSessionError(err)) {
              markSessionCatalogDeleted(
                workspace.client,
                [sessionId],
                workspaceCwd ?? primaryWorkspaceCwd,
              );
            }
            if (!isAbortError(err)) {
              onError(err, t('sidebar.switchFailed'));
            }
          } finally {
            setSessionBusy(sessionId, false, workspaceCwd);
          }
        })();
      };
      if (approvedNavigation) beginLoad();
      else runNavigationWithGuard(beginLoad);
    },
    [
      currentSessionIdentity,
      onError,
      onLoadSession,
      onSelectCurrentSession,
      primaryWorkspaceCwd,
      setSessionBusy,
      t,
      workspace.client,
    ],
  );

  const moveFollowState = {
    navigation: useWebShellNavigation(),
    currentSessionId,
    currentSessionIdentity,
    disconnected: connection.status === 'disconnected',
    handleLoadSession,
    lockedWorkspaceCwd,
    client: workspace.client,
  };
  const moveFollowStateRef = useRef(moveFollowState);
  moveFollowStateRef.current = moveFollowState;

  const submitMove = useCallback(
    (session: DaemonSessionSummary, targetCwd: string) =>
      executeSidebarSingleMove({
        session,
        targetCwd,
        workspaces,
        moveFollowStateRef,
        sidebarMountedRef,
        sidebarRef,
        getSessionWorkspaceCwd,
        getSessionIdentity,
        getDaemonBaseUrl,
        setMoveSubmitting,
        setMoveError,
        setMoveCandidate,
        bumpWorkspaceReload,
        refreshWorkspace: sessionCatalogController.refreshWorkspace,
        t,
      }),
    [
      bumpWorkspaceReload,
      getSessionWorkspaceCwd,
      sessionCatalogController,
      t,
      workspaces,
    ],
  );

  const { sessionDragProps, workspaceDropProps } = useSidebarSessionDrag(
    workspaceFeatures?.includes('session_references') === true,
    getMoveTargets,
    submitMove,
  );

  const owner = livePresence?.coordinator;
  const livePendingRow = livePresence ? (
    <LivePendingRow
      label={t('sidebar.liveVoicePending')}
      onOpen={
        owner
          ? () => handleLoadSession(owner.sessionId, owner.workspaceCwd)
          : undefined
      }
    />
  ) : null;

  const [editingRecent, setEditingRecent] = useState(false);
  const startRename = useCallback(
    (session: DaemonSessionSummary, recent = false) => {
      if (!canRenameSession(session)) return;
      const identity = getIdentityForSession(session);
      if (busySessionIdsRef.current.has(identity)) return;
      setEditingRecent(recent);
      renameDraftsRef.current.clear();
      setEditingSession(session);
      setEditingSessionIdentity(identity);
      editingSessionIdentityRef.current = identity;
    },
    [canRenameSession, getIdentityForSession],
  );

  const cancelRename = useCallback(() => {
    const identity = editingSessionIdentityRef.current;
    if (identity !== null) renameDraftsRef.current.delete(identity);
    setEditingRecent(false);
    setEditingSession(null);
    setEditingSessionIdentity(null);
    editingSessionIdentityRef.current = null;
  }, []);
  useEffect(() => {
    if (editingSession && !canRenameSession(editingSession)) {
      cancelRename();
    }
  }, [canRenameSession, cancelRename, editingSession]);

  useEffect(() => {
    if (railLayout) {
      if (homeHidden && !homePreviewOpen) {
        setSearchOpen(false);
        setCollapsedSessionsOpen(false);
        cancelRename();
        setGroupMenu(null);
      }
      // Live disables search; clear its open state so returning does not
      // reopen the dialog and steal focus. Channels still supports search.
      if (liveView) {
        setSearchOpen(false);
      }
      return;
    }
    if (!collapsed) {
      setCollapsedSessionsOpen(false);
      setSearchOpen(false);
      cancelRename();
      setGroupMenu(null);
    } else if (!collapsedSessionsOpen) {
      // A stale open search or rename editor would otherwise mount its
      // autofocused input inside the collapsed hover popover and steal
      // focus from the composer on every hover-open, so reset it whenever
      // the collapsed surface is not showing (sidebar collapse, hover-out,
      // or dismissal). Radix's outside-interaction
      // dismissal unmounts a focused input without firing blur. A stale
      // group picker would likewise block dismissal of the next
      // hover-opened switcher.
      setSearchOpen(false);
      cancelRename();
      setGroupMenu(null);
    }
  }, [
    cancelRename,
    collapsed,
    collapsedSessionsOpen,
    railLayout,
    homeHidden,
    homePreviewOpen,
    liveView,
  ]);

  useEffect(() => {
    if (projectFeaturesEnabled) return;
    setCollapsedSessionsOpen(false);
    setSearchOpen(false);
    cancelRename();
    setGroupMenu(null);
  }, [cancelRename, projectFeaturesEnabled]);

  const submitSessionRename = useCallback(
    (targetSession: DaemonSessionSummary, displayName: string) => {
      const nextName = displayName.trim();
      if (!nextName || !canRenameSession(targetSession)) {
        return false;
      }
      const sessionId = targetSession.sessionId;
      const workspaceCwd = getSessionWorkspaceCwd(targetSession);
      const sessionIdentity = getIdentityForSession(targetSession);
      if (busySessionIdsRef.current.has(sessionIdentity)) {
        return false;
      }
      setSessionBusy(sessionId, true, workspaceCwd);
      let renamed = false;
      const rename = isCurrentSession(targetSession)
        ? actions.renameSession(nextName)
        : workspaceCwd
          ? workspace.client
              .workspaceByCwd(workspaceCwd)
              .updateSessionMetadata(sessionId, { displayName: nextName })
          : workspace.client.updateSessionMetadata(sessionId, {
              displayName: nextName,
            });
      rename
        .then((result: SessionMetadataResult | void) => {
          renamed = true;
          // The daemon clamps displayName to 256 chars and reports the stored
          // value; propagate that instead of the locally typed string so the
          // catalog cache never disagrees with the daemon.
          const effectiveName =
            typeof result?.displayName === 'string' && result.displayName
              ? result.displayName
              : nextName;
          renameArchivedExtraSession(sessionIdentity, effectiveName);
          invalidateSessionTitleHistoryCache(sessionId);
          if (workspaceCwd) {
            if (onSessionRenameConfirmed) {
              onSessionRenameConfirmed(workspaceCwd, sessionId, effectiveName);
            } else {
              sessionCatalogController.renamed(
                workspaceCwd,
                sessionId,
                effectiveName,
              );
            }
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          bumpWorkspaceReload();
        })
        .catch((err: unknown) => {
          onError(err, t('sidebar.renameFailed'));
        })
        .finally(() => {
          if (!renamed && workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          setSessionBusy(sessionId, false, workspaceCwd);
        });
      return true;
    },
    [
      actions,
      bumpWorkspaceReload,
      canRenameSession,
      getIdentityForSession,
      getSessionWorkspaceCwd,
      isCurrentSession,
      onSessionRenameConfirmed,
      onError,
      renameArchivedExtraSession,
      sessionCatalogController,
      setSessionBusy,
      t,
      workspace.client,
    ],
  );
  const suggestTitle = useSidebarSessionTitleSuggester(
    workspace.client,
    workspace.capabilities,
    getSessionWorkspaceCwd,
  );
  const loadTitleHistory = useSidebarSessionTitleHistoryLoader(
    workspace.client,
    workspace.capabilities,
    getSessionWorkspaceCwd,
  );
  const saveRename = useCallback(
    (displayName: string) => {
      const nextName = displayName.trim();
      if (
        !nextName ||
        !editingSession ||
        editingSessionIdentity !== getIdentityForSession(editingSession) ||
        !canRenameSession(editingSession)
      ) {
        cancelRename();
        return;
      }
      const sessionIdentity = getIdentityForSession(editingSession);
      if (busySessionIdsRef.current.has(sessionIdentity)) {
        return;
      }
      // Close the editor before the round trip: the draft is committed, and
      // holding the form open until the daemon answers reads as a stall.
      if (editingSessionIdentityRef.current === sessionIdentity) {
        cancelRename();
      }
      submitSessionRename(editingSession, nextName);
    },
    [
      canRenameSession,
      cancelRename,
      editingSession,
      editingSessionIdentity,
      getIdentityForSession,
      submitSessionRename,
    ],
  );
  const openRenameDialog = useCallback(
    (session: DaemonSessionSummary) => {
      if (!canRenameSession(session)) return;
      const identity = getIdentityForSession(session);
      if (busySessionIdsRef.current.has(identity)) return;
      setDetailsDialogTarget(null);
      setRenameDialogTarget({
        session,
        value: getSessionLabel(session, t('sidebar.untitledSession')),
      });
    },
    [canRenameSession, getIdentityForSession, t],
  );

  useEffect(() => {
    if (renameDialogTarget && !canRenameSession(renameDialogTarget.session)) {
      setRenameDialogTarget(null);
    }
  }, [canRenameSession, renameDialogTarget]);

  useEffect(() => {
    if (selectionMode) {
      closeActionSheetRef.current();
      setDetailsDialogTarget(null);
    }
  }, [selectionMode]);

  useEffect(() => {
    if (!actionSheetTarget || actionSheetTarget.standalone) {
      return;
    }
    const targetCwd = actionSheetTarget.session.workspaceCwd;
    if (
      targetCwd &&
      workspaces.length > 0 &&
      targetCwd !== primaryWorkspaceCwd &&
      !workspaces.some((entry) => entry.cwd === targetCwd)
    ) {
      closeActionSheet();
    }
  }, [actionSheetTarget, closeActionSheet, primaryWorkspaceCwd, workspaces]);

  useEffect(() => {
    if (!detailsDialogTarget || detailsDialogTarget.standalone) {
      return;
    }
    const targetCwd = detailsDialogTarget.session.workspaceCwd;
    if (
      targetCwd &&
      workspaces.length > 0 &&
      targetCwd !== primaryWorkspaceCwd &&
      !workspaces.some((entry) => entry.cwd === targetCwd)
    ) {
      setDetailsDialogTarget(null);
    }
  }, [detailsDialogTarget, primaryWorkspaceCwd, workspaces]);

  const prevMobileOpenRef = useRef(Boolean(mobileOpen));
  useEffect(() => {
    if (prevMobileOpenRef.current && !mobileOpen) {
      closeActionSheet();
    }
    prevMobileOpenRef.current = Boolean(mobileOpen);
  }, [closeActionSheet, mobileOpen]);

  const handleBindPrSuccessRefresh = useCallback(
    (workspaceCwd?: string) => {
      if (workspaceCwd) sessionCatalogController.refreshWorkspace(workspaceCwd);
      bumpWorkspaceReload();
    },
    [bumpWorkspaceReload, sessionCatalogController],
  );
  const handleBindPrErrorRefresh = useCallback(
    (workspaceCwd?: string) => {
      if (workspaceCwd) sessionCatalogController.refreshWorkspace(workspaceCwd);
    },
    [sessionCatalogController],
  );
  const bindPrDialog = useSessionPrBindController({
    isCurrentSession,
    getWorkspaceCwd: getSessionWorkspaceCwd,
    client: workspace.client,
    actions,
    onSuccessRefresh: handleBindPrSuccessRefresh,
    onErrorRefresh: handleBindPrErrorRefresh,
    t,
  });
  const handleBindPrFromMenu = bindPrDialog.open;
  const sessionPrUnbindEnabled =
    (
      connection.capabilities?.features ?? workspace.capabilities?.features
    )?.includes(SESSION_PR_UNBIND_FEATURE) === true;
  const getSessionPrRefreshAction = useHostSessionPrRefreshFactory({
    workspaces,
    workspaceCapabilities: workspace.capabilities,
    connectionCapabilities: connection.capabilities,
    connectionWorkspaceCwd: connection.workspaceCwd,
    lockedWorkspaceCwd,
    features:
      connection.capabilities?.features ?? workspace.capabilities?.features,
    client: workspace.client,
    refreshWorkspace: sessionCatalogController.refreshWorkspace,
  });
  const getSessionPrActions = useSessionPrActionsFactory({
    resolveScope: resolveSessionWorkspaceScope,
    features:
      connection.capabilities?.features ?? workspace.capabilities?.features,
    client: workspace.client,
    refreshWorkspace: sessionCatalogController.refreshWorkspace,
  });
  const handleDeleteSession = useCallback(
    (session: DaemonSessionSummary) => {
      if (!canDeleteSession(session)) return;
      setDeleteCandidate(session);
    },
    [canDeleteSession],
  );

  const setSessionExporting = useCallback(
    (sessionId: string, exporting: boolean, workspaceCwd?: string) => {
      const identity = getSessionIdentity(
        sessionId,
        workspaceCwd || primaryWorkspaceCwd,
      );
      const next = new Set(exportingSessionIdsRef.current);
      if (exporting) {
        next.add(identity);
      } else {
        next.delete(identity);
      }
      exportingSessionIdsRef.current = next;
      setExportingSessionIds(next);
    },
    [primaryWorkspaceCwd],
  );

  const handleExportSession = useCallback(
    (session: DaemonSessionSummary) => {
      const sessionId = session.sessionId;
      const sessionIdentity = getIdentityForSession(session);
      const archived = session.isArchived === true;
      const activeExportScope = getActiveExportScope(session);
      if (
        !sessionActionItems.has('export') ||
        (archived
          ? !getArchivedExportWorkspaceCwd(session)
          : !activeExportScope) ||
        exportingSessionIdsRef.current.has(sessionIdentity)
      ) {
        return;
      }
      setSessionExporting(sessionId, true, session.workspaceCwd);
      void (async () => {
        try {
          let result;
          if (archived) {
            const workspaceCwd = getArchivedExportWorkspaceCwd(session);
            if (!workspaceCwd) return;
            result = await workspace.client
              .workspaceByCwd(workspaceCwd)
              .exportArchivedSession(sessionId, { format: 'html' });
          } else if (activeExportScope?.kind === 'primary') {
            result = await exportSession(sessionId, 'html');
          } else if (activeExportScope?.kind === 'locked') {
            result = await workspace.client
              .workspaceByCwd(activeExportScope.cwd)
              .exportSession(sessionId, { format: 'html' });
          } else {
            return;
          }
          const blob = new Blob([result.content], {
            type: result.mimeType || 'text/html',
          });
          const url = URL.createObjectURL(blob);
          try {
            const link = document.createElement('a');
            link.href = url;
            link.download = result.filename;
            document.body.appendChild(link);
            link.click();
            link.remove();
          } finally {
            URL.revokeObjectURL(url);
          }
        } catch (err) {
          onError(err, t('sidebar.exportFailed'));
        } finally {
          setSessionExporting(sessionId, false, session.workspaceCwd);
        }
      })();
    },
    [
      exportSession,
      getActiveExportScope,
      getArchivedExportWorkspaceCwd,
      getIdentityForSession,
      onError,
      setSessionExporting,
      sessionActionItems,
      t,
      workspace.client,
    ],
  );

  const confirmDeleteSession = useCallback(() => {
    if (!deleteCandidate) return;
    const sessionId = deleteCandidate.sessionId;
    const sessionIdentity = getIdentityForSession(deleteCandidate);
    if (!canDeleteSession(deleteCandidate)) {
      setDeleteCandidate(null);
      return;
    }
    // Captured before the request: the daemon's terminal `session_closed`
    // frame clears `connection.sessionId` before the delete resolves (#12619).
    const attachedSessionId = isCurrentSession(deleteCandidate)
      ? sessionId
      : undefined;
    const currentSessionId = connection.sessionId;
    const currentWorkspaceCwd = connection.workspaceCwd;
    const scope = resolveSessionWorkspaceScope(deleteCandidate);
    const includeChildren = deleteChildren.single.includeChildren;
    const impact = deleteChildren.single.impact;
    setDeleteCandidate(null);
    closeActionSheet(sessionIdentity);
    if (
      scope.kind !== 'primary' &&
      scope.kind !== 'locked' &&
      scope.kind !== 'restricted'
    ) {
      return;
    }
    if (busySessionIdsRef.current.has(sessionIdentity)) return;
    executeSidebarSingleDelete({
      candidate: deleteCandidate,
      scope,
      primaryWorkspaceCwd,
      client: workspace.client,
      deleteSession,
      deleteArchivedSession,
      includeChildren,
      hasDeleteIncludeChildren,
      hasDeleteIdleGuard,
      deletableDescendants: impact.deletable,
      batchSize: SESSION_ARCHIVE_BATCH_SIZE,
      attachedSessionId,
      currentSessionId,
      currentWorkspaceCwd,
      generatedUiOwner,
      removeArchivedExtraSessions,
      onSessionsDeleted,
      bumpWorkspaceReload,
      refreshWorkspace: sessionCatalogController.refreshWorkspace,
      reloadArchived,
      onError,
      deleteFailedLabel: t('sidebar.deleteFailed'),
      childrenSkippedNotice: (count) =>
        t('sidebar.deleteChildrenSkippedNotice', { count }),
      setSessionBusy,
    });
  }, [
    bumpWorkspaceReload,
    canDeleteSession,
    closeActionSheet,
    connection.sessionId,
    connection.workspaceCwd,
    deleteArchivedSession,
    deleteCandidate,
    deleteChildren.single.impact,
    deleteChildren.single.includeChildren,
    deleteSession,
    generatedUiOwner,
    getIdentityForSession,
    hasDeleteIdleGuard,
    hasDeleteIncludeChildren,
    isCurrentSession,
    onError,
    onSessionsDeleted,
    primaryWorkspaceCwd,
    reloadArchived,
    removeArchivedExtraSessions,
    resolveSessionWorkspaceScope,
    sessionCatalogController,
    setSessionBusy,
    t,
    workspace.client,
  ]);

  const handleRenameFromMenu = useCallback(
    (session: DaemonSessionSummary, recent = false) => {
      renameFocusSuppressRef.current = true;
      startRename(session, recent);
    },
    [startRename],
  );

  const handleCreateGroup = useCallback(() => {
    if (!canOrganizeWorkspace()) return;
    setGroupMenu(null);
    setGroupName('');
    setGroupColor(getDefaultGroupColor(colorOptions));
    setLastValidCustomGroupColor(DEFAULT_CUSTOM_GROUP_COLOR);
    setGroupEditor({ mode: 'create' });
  }, [canOrganizeWorkspace, colorOptions]);

  const handleCreateWorkspaceGroup = useCallback(
    (workspaceCwd: string) => {
      if (!canOrganizeWorkspace(workspaceCwd)) return;
      void (async () => {
        try {
          const catalog = await workspace.client
            .workspaceByCwd(workspaceCwd)
            .listSessionGroups();
          setGroupMenu(null);
          setGroupName('');
          setGroupColor(getDefaultGroupColor(catalog.colorOptions));
          setLastValidCustomGroupColor(DEFAULT_CUSTOM_GROUP_COLOR);
          setGroupEditor({ mode: 'create', workspaceCwd });
        } catch (err) {
          onError(err, t('sidebar.groupsLoadFailed'));
        }
      })();
    },
    [canOrganizeWorkspace, onError, t, workspace.client],
  );

  const handleCreateGroupForSession = useCallback(
    (session: DaemonSessionSummary) => {
      if (!canOrganizeSession(session, 'group')) return;
      setGroupMenu(null);
      setGroupName('');
      setGroupColor(getDefaultGroupColor(colorOptions));
      setLastValidCustomGroupColor(DEFAULT_CUSTOM_GROUP_COLOR);
      setGroupEditor({
        mode: 'create',
        targetSession: session,
        workspaceCwd: session.workspaceCwd,
      });
    },
    [canOrganizeSession, colorOptions],
  );

  const handleRenameGroup = useCallback(
    (group: DaemonSessionGroup, workspaceCwd?: string) => {
      if (!canOrganizeWorkspace(workspaceCwd)) return;
      setGroupName(group.name);
      setGroupColor(group.color);
      setLastValidCustomGroupColor(
        normalizeHexColorInput(group.color) ?? DEFAULT_CUSTOM_GROUP_COLOR,
      );
      setGroupEditor({ mode: 'edit', group, workspaceCwd });
    },
    [canOrganizeWorkspace],
  );

  const closeGroupEditor = useCallback(() => {
    if (groupBusy) return;
    setGroupEditor(null);
    setGroupName('');
    setGroupColor(getDefaultGroupColor(colorOptions));
    setLastValidCustomGroupColor(DEFAULT_CUSTOM_GROUP_COLOR);
  }, [colorOptions, groupBusy]);

  const saveGroupEditor = useCallback(() => {
    if (!groupEditor) return;
    if (
      !canOrganizeWorkspace(groupEditor.workspaceCwd) ||
      (groupEditor.targetSession &&
        !canOrganizeSession(groupEditor.targetSession, 'group'))
    ) {
      closeGroupEditor();
      return;
    }
    const name = groupName.trim();
    const color = normalizeGroupColorInput(
      groupColor,
      colorOptions.length > 0 ? colorOptions : SESSION_GROUP_COLORS,
    );
    if (!name || !color) return;
    void (async () => {
      setGroupBusy(true);
      const reportCreatedGroupAssignmentFailure = (error: unknown) => {
        setGroupEditor(null);
        setGroupName('');
        if (groupEditor.workspaceCwd) {
          bumpWorkspaceReload();
        } else {
          void reloadGroups().catch(() => undefined);
        }
        onError(error, t('sidebar.groupAssignFailedAfterCreate'));
      };
      try {
        const scope = resolveWorkspaceScope(groupEditor.workspaceCwd);
        const groupActions =
          scope.kind === 'primary'
            ? workspaceActions
            : scope.kind === 'locked' || scope.kind === 'restricted'
              ? workspace.client.workspaceByCwd(scope.cwd)
              : undefined;
        if (!groupActions) return;
        const group =
          groupEditor.mode === 'create'
            ? await groupActions.createSessionGroup({
                name,
                color,
              })
            : await groupActions.updateSessionGroup(groupEditor.group!.id, {
                name,
                color,
              });
        if (groupEditor.mode === 'create') {
          if (groupEditor.targetSession) {
            try {
              const livePolicy = groupAssignmentPolicyRef.current;
              const targetScope = livePolicy?.resolveWorkspaceScope(
                groupEditor.targetSession.workspaceCwd,
              );
              if (
                !livePolicy ||
                !targetScope ||
                !livePolicy.canOrganizeSession(
                  groupEditor.targetSession,
                  'group',
                ) ||
                targetScope.kind !== scope.kind ||
                targetScope.cwd !== scope.cwd
              ) {
                reportCreatedGroupAssignmentFailure(
                  new Error(t('sidebar.groupAssignFailedAfterCreate')),
                );
                return;
              }
              const targetActions = livePolicy.getSessionWorkspaceActions(
                groupEditor.targetSession,
              );
              if (!targetActions) {
                reportCreatedGroupAssignmentFailure(
                  new Error(t('sidebar.groupAssignFailedAfterCreate')),
                );
                return;
              }
              await targetActions.updateSessionOrganization(
                groupEditor.targetSession.sessionId,
                // Assigning a named group clears any color tag (single choice
                // in the UI), matching assignSessionGroup.
                { groupId: group.id, color: null },
              );
              bumpWorkspaceReload();
            } catch (err) {
              reportCreatedGroupAssignmentFailure(err);
              return;
            }
          }
        }
        setGroupEditor(null);
        setGroupName('');
        if (groupEditor.workspaceCwd) {
          bumpWorkspaceReload();
        } else {
          void reloadGroups().catch(() => undefined);
        }
      } catch (err) {
        onError(
          err,
          groupEditor.mode === 'create'
            ? t('sidebar.groupCreateFailed')
            : t('sidebar.groupUpdateFailed'),
        );
      } finally {
        const workspaceCwd = groupEditor.workspaceCwd ?? primaryWorkspaceCwd;
        if (workspaceCwd) {
          sessionCatalogController.refreshWorkspace(workspaceCwd);
        }
        setGroupBusy(false);
      }
    })();
  }, [
    bumpWorkspaceReload,
    colorOptions,
    groupColor,
    groupEditor,
    groupName,
    canOrganizeSession,
    canOrganizeWorkspace,
    closeGroupEditor,
    onError,
    primaryWorkspaceCwd,
    reloadGroups,
    resolveWorkspaceScope,
    sessionCatalogController,
    t,
    workspaceActions,
    workspace.client,
  ]);

  const handleDeleteGroup = useCallback(
    (group: DaemonSessionGroup, workspaceCwd?: string) => {
      if (!canOrganizeWorkspace(workspaceCwd)) return;
      setDeleteGroupCandidate({ group, workspaceCwd });
    },
    [canOrganizeWorkspace],
  );

  const confirmDeleteGroup = useCallback(() => {
    if (!deleteGroupCandidate) return;
    if (!canOrganizeWorkspace(deleteGroupCandidate.workspaceCwd)) {
      setDeleteGroupCandidate(null);
      return;
    }
    setGroupBusy(true);
    const scope = resolveWorkspaceScope(deleteGroupCandidate.workspaceCwd);
    const groupActions =
      scope.kind === 'primary'
        ? workspaceActions
        : scope.kind === 'locked' || scope.kind === 'restricted'
          ? workspace.client.workspaceByCwd(scope.cwd)
          : undefined;
    if (!groupActions) {
      setGroupBusy(false);
      return;
    }
    groupActions
      .deleteSessionGroup(deleteGroupCandidate.group.id)
      .then(() => {
        setDeleteGroupCandidate(null);
        if (deleteGroupCandidate.workspaceCwd) {
          bumpWorkspaceReload();
        }
      })
      .catch((err: unknown) => onError(err, t('sidebar.groupDeleteFailed')))
      .then(() =>
        deleteGroupCandidate.workspaceCwd
          ? undefined
          : reloadGroups().catch(() => undefined),
      )
      .finally(() => {
        const workspaceCwd =
          deleteGroupCandidate.workspaceCwd ?? primaryWorkspaceCwd;
        if (workspaceCwd) {
          sessionCatalogController.refreshWorkspace(workspaceCwd);
        }
        setGroupBusy(false);
      });
  }, [
    deleteGroupCandidate,
    canOrganizeWorkspace,
    onError,
    primaryWorkspaceCwd,
    reloadGroups,
    t,
    bumpWorkspaceReload,
    resolveWorkspaceScope,
    sessionCatalogController,
    workspace.client,
    workspaceActions,
  ]);

  useEffect(() => {
    if (deleteCandidate && !canDeleteSession(deleteCandidate)) {
      setDeleteCandidate(null);
    }
  }, [canDeleteSession, deleteCandidate]);

  useEffect(() => {
    if (groupMenu && !canOrganizeSession(groupMenu.session, 'group')) {
      setGroupMenu(null);
    }
  }, [canOrganizeSession, groupMenu]);

  useEffect(() => {
    if (
      groupEditor &&
      (!canOrganizeWorkspace(groupEditor.workspaceCwd) ||
        (groupEditor.targetSession &&
          !canOrganizeSession(groupEditor.targetSession, 'group')))
    ) {
      setGroupEditor(null);
      setGroupName('');
    }
  }, [canOrganizeSession, canOrganizeWorkspace, groupEditor]);

  useEffect(() => {
    if (
      deleteGroupCandidate &&
      !canOrganizeWorkspace(deleteGroupCandidate.workspaceCwd)
    ) {
      setDeleteGroupCandidate(null);
    }
  }, [canOrganizeWorkspace, deleteGroupCandidate]);

  const handleTogglePin = useCallback(
    async (session: DaemonSessionSummary) => {
      const sessionId = session.sessionId;
      const sessionIdentity = getIdentityForSession(session);
      if (
        !canOrganizeSession(session, 'pin') ||
        busySessionIdsRef.current.has(sessionIdentity)
      ) {
        return false;
      }
      const targetPinned = !session.isPinned;
      const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
      const optimisticPinnedAt = new Date().toISOString();
      const storeToggle = (pinned: boolean, pinnedAt?: string): void => {
        if (!workspaceCwd) return;
        sessionCatalogController.toggleSessionPinned(workspaceCwd, session, {
          pinned,
          ...(pinned && pinnedAt !== undefined ? { pinnedAt } : {}),
        });
      };
      let rpcSucceeded = false;
      const markRpcSettled = (): void => {
        setOptimisticPins((previous) => {
          const entry = previous.get(sessionIdentity);
          if (!entry) return previous;
          const next = new Map(previous);
          next.set(sessionIdentity, { ...entry, rpcSettled: true });
          return next;
        });
      };
      const applyOptimistic = (): void => {
        setOptimisticPins((previous) => {
          const next = new Map(previous);
          next.set(sessionIdentity, {
            session,
            pinned: targetPinned,
            rpcSettled: false,
            ...(targetPinned ? { pinnedAt: optimisticPinnedAt } : {}),
          });
          return next;
        });
      };
      const rollbackOptimistic = (): void => {
        setOptimisticPins((previous) => {
          if (!previous.has(sessionIdentity)) return previous;
          const next = new Map(previous);
          next.delete(sessionIdentity);
          return next;
        });
      };
      // Reflect the toggle immediately. The catalog store applies it to
      // every loaded page so churn cannot drop it, and the refresh below
      // replaces those pages with authoritative state when it lands.
      applyOptimistic();
      storeToggle(targetPinned, optimisticPinnedAt);
      setSessionBusy(sessionId, true, session.workspaceCwd);
      const sessionActions = getSessionWorkspaceActions(session);
      if (!sessionActions) {
        rollbackOptimistic();
        storeToggle(!targetPinned, session.pinnedAt);
        setSessionBusy(sessionId, false, session.workspaceCwd);
        return false;
      }
      return sessionActions
        .updateSessionOrganization(sessionId, {
          isPinned: targetPinned,
        })
        .then(() => {
          rpcSucceeded = true;
          bumpWorkspaceReload();
          return true;
        })
        .catch((err: unknown) => {
          rollbackOptimistic();
          storeToggle(!targetPinned, session.pinnedAt);
          onError(err, t('sidebar.organizationFailed'));
          return false;
        })
        .finally(() => {
          if (workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          if (rpcSucceeded) markRpcSettled();
          setSessionBusy(sessionId, false, session.workspaceCwd);
        });
    },
    [
      bumpWorkspaceReload,
      getIdentityForSession,
      getSessionWorkspaceActions,
      onError,
      primaryWorkspaceCwd,
      canOrganizeSession,
      sessionCatalogController,
      setSessionBusy,
      t,
    ],
  );

  const handleArchive = useCallback(
    (session: DaemonSessionSummary) => {
      const sessionId = session.sessionId;
      const sessionIdentity = getIdentityForSession(session);
      // The daemon force-ends a live turn on archive; keep the current
      // session off-limits, mirroring the delete guard.
      if (!canArchiveSession(session)) return;
      if (busySessionIdsRef.current.has(sessionIdentity)) return;
      const scope = resolveSessionWorkspaceScope(session);
      const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
      setSessionBusy(sessionId, true, session.workspaceCwd);
      void (async () => {
        try {
          if (scope.kind === 'locked' || scope.kind === 'restricted') {
            const result = await workspace.client
              .workspaceByCwd(scope.cwd)
              .archiveSessionsData([sessionId]);
            const itemError = result.errors.find(
              (entry) => entry.sessionId === sessionId,
            );
            if (itemError) {
              onError(new Error(itemError.error), t('sidebar.archiveFailed'));
            } else if (
              result.notFound.includes(sessionId) ||
              (!result.archived.includes(sessionId) &&
                !result.alreadyArchived.includes(sessionId))
            ) {
              onError(
                new Error(t('sidebar.archiveFailed')),
                t('sidebar.archiveFailed'),
              );
            } else {
              markArchived(workspace.client, sessionId, workspaceCwd);
            }
          } else if (scope.kind === 'primary') {
            if (await archiveSession(sessionId)) {
              markArchived(workspace.client, sessionId, workspaceCwd);
            }
          } else {
            return;
          }
        } catch (err) {
          onError(err, t('sidebar.archiveFailed'));
        } finally {
          bumpWorkspaceReload();
          if (scope.kind !== 'primary' && workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          setSessionBusy(sessionId, false, session.workspaceCwd);
        }
      })();
    },
    [
      archiveSession,
      bumpWorkspaceReload,
      canArchiveSession,
      getIdentityForSession,
      onError,
      primaryWorkspaceCwd,
      sessionCatalogController,
      setSessionBusy,
      t,
      resolveSessionWorkspaceScope,
      workspace.client,
    ],
  );

  const archiveSelectedSession = useCallback(
    async (session: DaemonSessionSummary) => {
      if (
        !connection.capabilities?.features?.includes(
          'session_archive_idle_guard',
        )
      )
        return false;
      if (!canArchiveSession(session)) return false;
      const identity = getIdentityForSession(session);
      if (busySessionIdsRef.current.has(identity)) return false;
      const scope = resolveSessionWorkspaceScope(session);
      if (
        scope.kind !== 'primary' &&
        scope.kind !== 'locked' &&
        scope.kind !== 'restricted'
      )
        return false;
      setSessionBusy(session.sessionId, true, session.workspaceCwd);
      try {
        const client =
          scope.kind === 'primary'
            ? workspace.client
            : workspace.client.workspaceByCwd(scope.cwd);
        const result = await client.archiveSessionsData([session.sessionId], {
          requireIdle: true,
        });
        const error = result.errors.find(
          (entry) => entry.sessionId === session.sessionId,
        );
        if (error) throw new Error(error.error);
        if (
          !result.archived.includes(session.sessionId) &&
          !result.alreadyArchived.includes(session.sessionId)
        )
          throw new Error(t('sidebar.archiveFailed'));
        markArchived(
          workspace.client,
          session.sessionId,
          session.workspaceCwd ?? scope.cwd,
        );
        return true;
      } catch (error) {
        onError(error, t('sidebar.archiveFailed'));
        return false;
      } finally {
        bumpWorkspaceReload();
        sessionCatalogController.refreshWorkspace(scope.cwd);
        setSessionBusy(session.sessionId, false, session.workspaceCwd);
      }
    },
    [
      canArchiveSession,
      getIdentityForSession,
      resolveSessionWorkspaceScope,
      connection.capabilities,
      setSessionBusy,
      workspace.client,
      onError,
      t,
      bumpWorkspaceReload,
      sessionCatalogController,
    ],
  );
  const selectionActionsRef = useRef({
    pin: handleTogglePin,
    archive: archiveSelectedSession,
  });
  useLayoutEffect(() => {
    selectionActionsRef.current = {
      pin: handleTogglePin,
      archive: archiveSelectedSession,
    };
  }, [handleTogglePin, archiveSelectedSession]);
  const pinnableSelected = useMemo(
    () =>
      [...selectedSessions.values()].filter(
        (session) =>
          !session.isPinned &&
          canOrganizeSession(session, 'pin') &&
          !busySessionIds.has(getIdentityForSession(session)),
      ),
    [
      busySessionIds,
      canOrganizeSession,
      getIdentityForSession,
      selectedSessions,
    ],
  );
  const archivableSelected = useMemo(
    () =>
      hasArchiveIdleGuard
        ? [...selectedSessions.values()].filter(
            (session) =>
              canArchiveSession(session) &&
              !busySessionIds.has(getIdentityForSession(session)),
          )
        : [],
    [
      busySessionIds,
      canArchiveSession,
      getIdentityForSession,
      hasArchiveIdleGuard,
      selectedSessions,
    ],
  );
  const latestCatalogByIdentity = useMemo(() => {
    const catalog = new Map<string, DaemonSessionSummary>();
    if (!selectedSessions.size) return catalog;
    for (const session of mergeKnownDeleteSessions({
      primarySessions: [],
      archivedSessions: [],
      secondaryQueries: secondaryActiveQueries,
      secondarySnapshots: secondaryActiveSnapshots,
      extraPages: [pinnedSessions, sessions],
    })) {
      catalog.set(getIdentityForSession(session), session);
    }
    return catalog;
  }, [
    getIdentityForSession,
    pinnedSessions,
    secondaryActiveQueries,
    secondaryActiveSnapshots,
    selectedSessions.size,
    sessions,
  ]);
  const deletePreview = snapshotBulkDelete(
    selectedSessions,
    latestCatalogByIdentity,
    (session, identity) =>
      canBulkDeleteSession(session) && !busySessionIds.has(identity),
  );
  const bulkMove = useSidebarBulkMove({
    features: connection.capabilities?.features,
    getKnownSessions: () => [
      ...sessions,
      ...secondaryActiveSessions,
      ...pinnedSessions,
    ],
    workspaces,
    lockedWorkspaceCwd,
    primaryWorkspaceCwd,
    sessionMoveEnabled,
    moveActionAllowed: sessionActionItems.has('move'),
    selectionMode,
    selectedSessions,
    selectedSessionsRef,
    setSelectedSessions,
    busySessionIds,
    bulkWorking,
    setBulkWorking,
    selectionGeneration,
    sidebarMountedRef,
    sidebarRef,
    moveFollowStateRef,
    getIdentityForSession,
    getSessionWorkspaceCwd,
    getSessionIdentity,
    getDaemonBaseUrl,
    getMoveTargets,
    bumpWorkspaceReload,
    refreshWorkspace: sessionCatalogController.refreshWorkspace,
    exitSelection,
    t,
  });
  const toggleWorkspaceSessions = useCallback(
    (sessions: DaemonSessionSummary[], select: boolean) => {
      if (bulkWorking) return;
      setSelectedSessions((previous) => {
        const next = new Map(previous);
        if (select) {
          for (const session of sessions) {
            const identity = getIdentityForSession(session);
            if (busySessionIdsRef.current.has(identity)) continue;
            if (!isSessionSelectable(session)) continue;
            next.set(identity, session);
          }
        } else {
          for (const session of sessions) {
            next.delete(getIdentityForSession(session));
          }
        }
        return next;
      });
    },
    [bulkWorking, getIdentityForSession, isSessionSelectable],
  );
  const runSelectionAction = async (action: 'pin' | 'archive') => {
    const generation = selectionGeneration.current;
    setBulkWorking(true);
    const remaining = new Map<string, DaemonSessionSummary>();
    for (const [identity, session] of selectedSessions) {
      if (generation !== selectionGeneration.current) break;
      const latest = selectedSessionsRef.current.get(identity) ?? session;
      if (action === 'pin') {
        if (latest.isPinned) continue;
        if (
          !canOrganizeSession(latest, 'pin') ||
          busySessionIdsRef.current.has(identity)
        ) {
          remaining.set(identity, latest);
          continue;
        }
      } else {
        if (
          !hasArchiveIdleGuard ||
          !canArchiveSession(latest) ||
          busySessionIdsRef.current.has(identity)
        ) {
          remaining.set(identity, latest);
          continue;
        }
      }
      if (!(await selectionActionsRef.current[action](latest)))
        remaining.set(identity, latest);
    }
    setBulkWorking(false);
    if (generation !== selectionGeneration.current) return;
    setSelectedSessions(remaining);
    if (remaining.size === 0) exitSelection();
  };
  const requestBulkDelete = () => {
    if (bulkWorking || deletePreview.sessions.length === 0) return;
    setBulkDeleteCandidate(deletePreview);
  };
  const confirmBulkDelete = useCallback(async () => {
    if (!bulkDeleteCandidate || bulkWorking) return;
    const generation = selectionGeneration.current;
    const candidate = bulkDeleteCandidate;
    setBulkDeleteCandidate(null);
    setBulkWorking(true);

    const groups = new Map<
      string,
      {
        scope: { kind: 'primary' | 'locked' | 'restricted'; cwd: string };
        entries: Array<{ identity: string; session: DaemonSessionSummary }>;
      }
    >();
    let confirmTimeDropped = 0;
    for (const session of candidate.sessions) {
      const identity = getIdentityForSession(session);
      const latest =
        latestCatalogByIdentity.get(identity) ??
        selectedSessionsRef.current.get(identity) ??
        session;
      if (
        !canBulkDeleteSession(latest) ||
        busySessionIdsRef.current.has(identity)
      ) {
        confirmTimeDropped += 1;
        continue;
      }
      const scope = resolveSessionWorkspaceScope(latest);
      if (
        scope.kind !== 'primary' &&
        scope.kind !== 'locked' &&
        scope.kind !== 'restricted'
      ) {
        confirmTimeDropped += 1;
        continue;
      }
      const key = scope.kind === 'primary' ? 'primary' : scope.cwd;
      const existing = groups.get(key);
      if (existing) {
        existing.entries.push({ identity, session: latest });
      } else {
        groups.set(key, {
          scope,
          entries: [{ identity, session: latest }],
        });
      }
    }

    const includeChildren = deleteChildren.bulk.includeChildren;
    if (includeChildren && !hasDeleteIncludeChildren) {
      appendLegacyBulkDeleteChildren({
        groups,
        descendants: deleteChildren.bulk.impact.descendants,
        getIdentityForSession,
        canBulkDeleteSession,
        primaryWorkspaceCwd,
      });
    }

    if (confirmTimeDropped > 0) {
      onError(
        new Error(
          t('sidebar.bulkDeleteSkippedNote', { count: confirmTimeDropped }),
        ),
        t('sidebar.deleteFailed'),
      );
    }

    const succeededIdentities = await executeSidebarBulkDeleteBatches({
      groups: groups.values(),
      rootClient: workspace.client,
      includeChildren,
      hasDeleteIncludeChildren,
      batchSize: SESSION_ARCHIVE_BATCH_SIZE,
      isStale: () => generation !== selectionGeneration.current,
      isCurrentSession,
      getCurrentAttachment: () => ({
        sessionId: connection.sessionId,
        workspaceCwd: connection.workspaceCwd,
      }),
      generatedUiOwner,
      removeArchivedExtraSessions,
      onSessionsDeleted,
      bumpWorkspaceReload,
      refreshWorkspace: sessionCatalogController.refreshWorkspace,
      reloadArchived,
      onError,
      deleteFailedLabel: t('sidebar.deleteFailed'),
      childrenSkippedNotice: (count) =>
        t('sidebar.deleteChildrenSkippedNotice', { count }),
      setSessionBusy,
    });

    setBulkWorking(false);
    if (generation !== selectionGeneration.current) return;
    const remaining = new Map<string, DaemonSessionSummary>();
    for (const [identity, session] of selectedSessionsRef.current) {
      if (!succeededIdentities.has(identity)) {
        remaining.set(identity, session);
      }
    }
    setSelectedSessions(remaining);
    if (remaining.size === 0) exitSelection();
  }, [
    bulkDeleteCandidate,
    bulkWorking,
    bumpWorkspaceReload,
    canBulkDeleteSession,
    connection.sessionId,
    connection.workspaceCwd,
    deleteChildren.bulk.impact.descendants,
    deleteChildren.bulk.includeChildren,
    primaryWorkspaceCwd,
    exitSelection,
    generatedUiOwner,
    hasDeleteIncludeChildren,
    getIdentityForSession,
    isCurrentSession,
    onError,
    onSessionsDeleted,
    latestCatalogByIdentity,
    reloadArchived,
    removeArchivedExtraSessions,
    resolveSessionWorkspaceScope,
    sessionCatalogController,
    setSessionBusy,
    t,
    workspace.client,
  ]);

  const handleUnarchive = useCallback(
    (session: DaemonSessionSummary) => {
      const sessionId = session.sessionId;
      const sessionIdentity = getIdentityForSession(session);
      if (!canUnarchiveSession(session)) return;
      if (busySessionIdsRef.current.has(sessionIdentity)) return;
      const scope = resolveSessionWorkspaceScope(session);
      const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
      const failUnarchive = () => {
        const message = t('sidebar.unarchiveFailed');
        onError(new Error(message), message);
        removeArchivedExtraSessions(scope.cwd, [sessionId]);
      };
      setSessionBusy(sessionId, true, session.workspaceCwd);
      void (async () => {
        let succeeded = false;
        try {
          if (scope.kind === 'locked' || scope.kind === 'restricted') {
            const result = await workspace.client
              .workspaceByCwd(scope.cwd)
              .unarchiveSessionsData([sessionId]);
            const itemError = result.errors.find(
              (entry) => entry.sessionId === sessionId,
            );
            if (itemError) {
              onError(new Error(itemError.error), t('sidebar.unarchiveFailed'));
            } else if (result.notFound?.includes(sessionId)) {
              failUnarchive();
            } else {
              succeeded = true;
            }
          } else if (scope.kind === 'primary') {
            succeeded = await unarchiveSession(sessionId);
            if (!succeeded) {
              failUnarchive();
            }
          } else {
            return;
          }
          if (succeeded) {
            unmarkArchived(workspace.client, sessionId, workspaceCwd);
            removeArchivedExtraSessions(scope.cwd, [sessionId]);
          }
        } catch (err) {
          onError(err, t('sidebar.unarchiveFailed'));
        } finally {
          bumpWorkspaceReload();
          if (scope.kind !== 'primary' && workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          setSessionBusy(sessionId, false, session.workspaceCwd);
        }
      })();
    },
    [
      bumpWorkspaceReload,
      canUnarchiveSession,
      getIdentityForSession,
      onError,
      primaryWorkspaceCwd,
      removeArchivedExtraSessions,
      sessionCatalogController,
      setSessionBusy,
      t,
      unarchiveSession,
      resolveSessionWorkspaceScope,
      workspace.client,
    ],
  );

  const loadGroupCatalogForSession = useCallback(
    async (session: DaemonSessionSummary): Promise<boolean> => {
      if (!canOrganizeSession(session, 'group')) return false;
      const requestId = invalidateGroupCatalogRequests();
      setActionSheetGroupsLoading(true);
      try {
        const sessionActions = getSessionWorkspaceActions(session);
        if (!sessionActions) return false;
        const catalog = await sessionActions.listSessionGroups();
        if (requestId !== groupMenuRequestRef.current) return false;
        if (!canOrganizeSession(session, 'group')) return false;
        setMenuGroups(catalog.groups);
        setMenuGroupsWorkspaceCwd(getSessionWorkspaceCwd(session));
        setColorOptions(catalog.colorOptions);
        return true;
      } catch (err) {
        if (requestId === groupMenuRequestRef.current) {
          onError(err, t('sidebar.groupsLoadFailed'));
        }
        return false;
      } finally {
        if (requestId === groupMenuRequestRef.current) {
          setActionSheetGroupsLoading(false);
        }
      }
    },
    [
      canOrganizeSession,
      getSessionWorkspaceActions,
      getSessionWorkspaceCwd,
      invalidateGroupCatalogRequests,
      onError,
      t,
    ],
  );

  const openGroupMenuFromAnchor = useCallback(
    async (anchorEl: HTMLElement, session: DaemonSessionSummary) => {
      if (!canOrganizeSession(session, 'group')) return;
      const returnFocus = groupMenuTriggerRef.current;
      const parentMenu = anchorEl.closest<HTMLElement>('[role="menu"]');
      // Selection unmounts this dropdown item; preserve its geometry up front.
      const savedRect = anchorEl.getBoundingClientRect();
      const requestId = invalidateGroupCatalogRequests();
      const anchorToken = rowMenuAnchor.holdGroup(session.sessionId);
      groupMenuOpeningRef.current = true;
      let groupCount = 0;
      try {
        const sessionActions = getSessionWorkspaceActions(session);
        if (!sessionActions) {
          rowMenuAnchor.release(anchorToken);
          return;
        }
        const catalog = await sessionActions.listSessionGroups();
        if (requestId !== groupMenuRequestRef.current) {
          rowMenuAnchor.release(anchorToken);
          return;
        }
        if (!canOrganizeSession(session, 'group')) {
          rowMenuAnchor.release(anchorToken);
          return;
        }
        setMenuGroups(catalog.groups);
        setMenuGroupsWorkspaceCwd(getSessionWorkspaceCwd(session));
        setColorOptions(catalog.colorOptions);
        groupCount = catalog.groups.length;
      } catch (err) {
        if (requestId === groupMenuRequestRef.current) {
          onError(err, t('sidebar.groupsLoadFailed'));
        }
        rowMenuAnchor.release(anchorToken);
        return;
      } finally {
        if (requestId === groupMenuRequestRef.current) {
          groupMenuOpeningRef.current = false;
        }
      }
      if (anchorToken !== null && !rowMenuAnchor.isActive(anchorToken)) {
        rowMenuAnchor.release(anchorToken);
        return;
      }
      // The More trigger keeps the session row alive after the parent menu closes.
      if (returnFocus ? !returnFocus.isConnected : !anchorEl.isConnected) {
        rowMenuAnchor.release(anchorToken);
        return;
      }
      const liveAnchor = returnFocus?.isConnected
        ? returnFocus
        : anchorEl.isConnected
          ? anchorEl
          : undefined;
      const rect = liveAnchor?.getBoundingClientRect() ?? savedRect;
      const viewportWidth =
        typeof window === 'undefined'
          ? rect.right + GROUP_MENU_WIDTH
          : window.innerWidth;
      const viewportHeight =
        typeof window === 'undefined' ? rect.top + 320 : window.innerHeight;
      const estimatedHeight = Math.min(
        320,
        34 * (groupCount + SESSION_GROUP_COLORS.length + 2) + 25,
      );
      const left =
        rect.right + GROUP_MENU_MARGIN + GROUP_MENU_WIDTH <= viewportWidth
          ? rect.right + GROUP_MENU_MARGIN
          : Math.max(
              GROUP_MENU_MARGIN,
              rect.left - GROUP_MENU_WIDTH - GROUP_MENU_MARGIN,
            );
      const top = Math.max(
        GROUP_MENU_MARGIN,
        Math.min(
          rect.top,
          viewportHeight - estimatedHeight - GROUP_MENU_MARGIN,
        ),
      );
      setGroupMenu({
        session,
        top,
        left,
        parentMenu: parentMenu ?? undefined,
        returnFocus: returnFocus ?? undefined,
      });
    },
    [
      canOrganizeSession,
      getSessionWorkspaceActions,
      getSessionWorkspaceCwd,
      invalidateGroupCatalogRequests,
      onError,
      rowMenuAnchor,
      t,
    ],
  );

  const assignSessionGroup = useCallback(
    (session: DaemonSessionSummary, groupId: string | null) => {
      const sessionId = session.sessionId;
      const sessionIdentity = getIdentityForSession(session);
      if (
        !canOrganizeSession(session, 'group') ||
        busySessionIdsRef.current.has(sessionIdentity)
      ) {
        return;
      }
      setGroupMenu(null);
      setSessionBusy(sessionId, true, session.workspaceCwd);
      const sessionActions = getSessionWorkspaceActions(session);
      if (!sessionActions) {
        setSessionBusy(sessionId, false, session.workspaceCwd);
        return;
      }
      sessionActions
        // Group and color are a single choice in the UI: assigning a named
        // group (or "Ungrouped", groupId=null) clears any color tag.
        .updateSessionOrganization(sessionId, { groupId, color: null })
        .then(() => {
          bumpWorkspaceReload();
        })
        .catch((err: unknown) => onError(err, t('sidebar.organizationFailed')))
        .finally(() => {
          const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
          if (workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          setSessionBusy(sessionId, false, session.workspaceCwd);
        });
    },
    [
      bumpWorkspaceReload,
      getIdentityForSession,
      getSessionWorkspaceActions,
      onError,
      primaryWorkspaceCwd,
      canOrganizeSession,
      sessionCatalogController,
      setSessionBusy,
      t,
    ],
  );

  const assignSessionColor = useCallback(
    (
      session: DaemonSessionSummary,
      color: DaemonSessionGroupPresetColor | null,
    ) => {
      const sessionId = session.sessionId;
      const sessionIdentity = getIdentityForSession(session);
      if (
        !canOrganizeSession(session, 'group') ||
        busySessionIdsRef.current.has(sessionIdentity)
      ) {
        return;
      }
      setGroupMenu(null);
      setSessionBusy(sessionId, true, session.workspaceCwd);
      const sessionActions = getSessionWorkspaceActions(session);
      if (!sessionActions) {
        setSessionBusy(sessionId, false, session.workspaceCwd);
        return;
      }
      sessionActions
        // Picking a color clears any named-group assignment (single choice).
        .updateSessionOrganization(sessionId, { color, groupId: null })
        .then(() => {
          bumpWorkspaceReload();
        })
        .catch((err: unknown) => onError(err, t('sidebar.organizationFailed')))
        .finally(() => {
          const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
          if (workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          setSessionBusy(sessionId, false, session.workspaceCwd);
        });
    },
    [
      bumpWorkspaceReload,
      getIdentityForSession,
      getSessionWorkspaceActions,
      onError,
      primaryWorkspaceCwd,
      canOrganizeSession,
      sessionCatalogController,
      setSessionBusy,
      t,
    ],
  );

  const { sessions: rows, pending } = useWorkspaceCreations(
    includePrimaryWorkspaceSessions ? creations : undefined,
    primaryWorkspaceCwd,
    selectedSessionSource,
    primaryFamilies,
    detailed,
    useActionSheet,
  );
  const rawSourceScopedSessions = useMemo(
    () => rows.map(applyOptimisticPin),
    [applyOptimisticPin, rows],
  );
  const {
    orderedSessions: sourceScopedSessions,
    anchorRef: primarySessionListRef,
  } = useSidebarOrderFreeze(rawSourceScopedSessions, {
    resetKey: `${primaryWorkspaceCwd ?? ''}\0${selectedSessionSource}\0${sessionSort}\0${workspaceSessionsReloadToken}`,
    disabled: sessionSort === 'createdAt',
  });
  const { stackSessions, stacksByIdentity } = useMemo(
    () =>
      deriveSidebarStacks(
        sourceScopedSessions,
        pinnedSessions,
        getIdentityForSession,
      ),
    [getIdentityForSession, pinnedSessions, sourceScopedSessions],
  );
  const isPrimaryStackSession = useCallback(
    (session: DaemonSessionSummary) =>
      sameWorkspacePath(getSessionWorkspaceCwd(session), primaryWorkspaceCwd),
    [getSessionWorkspaceCwd, primaryWorkspaceCwd],
  );
  const primaryStackSessions = useMemo(
    () =>
      primaryWorkspaceCwd
        ? stackSessions.filter(isPrimaryStackSession)
        : sourceScopedSessions,
    [
      isPrimaryStackSession,
      primaryWorkspaceCwd,
      sourceScopedSessions,
      stackSessions,
    ],
  );
  const isPinnedSectionMember = useCallback(
    (session: DaemonSessionSummary) =>
      pinnedSectionIdentities.has(getIdentityForSession(session)),
    [getIdentityForSession, pinnedSectionIdentities],
  );
  const filteredSessions = useMemo(() => {
    const unpinnedSessions =
      selectedSessionSource === 'channel'
        ? sourceScopedSessions
        : sourceScopedSessions.filter((session) => !session.isPinned);
    const nextSessions = unpinnedSessions.slice();
    if (
      organizationEnabled ||
      groupByParent ||
      sessionSort !== 'updatedAt' ||
      sourceScopedSessions.some(
        (session) => session.parentSessionId || session.groupSortAt,
      )
    ) {
      return nextSessions;
    }
    const createdTimeById = new Map(
      nextSessions.map((session) => [
        session.sessionId,
        getSessionCreatedTime(session),
      ]),
    );
    return nextSessions.sort(
      (a, b) =>
        (createdTimeById.get(b.sessionId) ?? 0) -
        (createdTimeById.get(a.sessionId) ?? 0),
    );
  }, [
    sessionSort,
    organizationEnabled,
    groupByParent,
    sourceScopedSessions,
    selectedSessionSource,
  ]);

  const isSessionUnread = useCallback(
    (s: DaemonSessionSummary) =>
      !isCurrentSession(s) && completedUnreadIds.has(getIdentityForSession(s)),
    [completedUnreadIds, getIdentityForSession, isCurrentSession],
  );
  const {
    pinnedSectionVisible,
    pinnedSectionHostsEditing,
    editingSessionIdForPrimaryTree,
    editingSessionIdForSections,
    editingSessionWorkspaceCwdForSections,
  } = usePrimaryTreeEditingId({
    liveView,
    selectedSessionSource,
    pinnedSessions,
    editingSessionIdentity,
    pinnedExpanded,
    getIdentityForSession,
    editingRecent,
    editingSession,
    primaryWorkspaceCwd,
  });
  const workingFold = useSidebarWorkingFold({
    primaryWorkspaceExpansionId,
    filteredSessions,
    sourceScopedSessions,
    primaryPagedSessions,
    onExpandVisible: setProjectSessionVisibleCount,
    selectionMode,
    isCurrentSession,
    isSessionUnread,
    isPinnedSectionMember,
    editingSessionIdentity,
    editingRecent,
    getIdentityForSession,
    connection,
  });
  const {
    tree: sessionTree,
    primaryActiveSessionId,
    activeSessionIdFor,
  } = useSidebarSessionTree({
    storageId: primaryWorkspaceExpansionId,
    sessions: sourceScopedSessions,
    stackPageSessions: primaryStackSessions,
    connection,
    primaryWorkspaceCwd,
    editingSessionId: editingSessionIdForPrimaryTree,
    isTouchActions,
    isSessionUnread,
  });
  const channelCatalogLoaded =
    channelCatalogEnabled && channelCatalogData !== undefined;
  const channelSessionSections = useMemo(
    () =>
      selectedSessionSource === 'channel' && channelCatalogLoaded
        ? groupSessionsByChannelType(
            workingFold.filteredActive,
            channelTypeCatalog,
            channelInstances,
            t('sidebar.channelType.other'),
          )
        : null,
    [
      channelCatalogLoaded,
      channelInstances,
      channelTypeCatalog,
      workingFold.filteredActive,
      selectedSessionSource,
      t,
    ],
  );
  const fullChannelSectionIds = useMemo(
    () =>
      selectedSessionSource === 'channel' && channelCatalogLoaded
        ? groupSessionsByChannelType(
            filteredSessions,
            channelTypeCatalog,
            channelInstances,
            t('sidebar.channelType.other'),
          ).map((group) => group.id)
        : [],
    [
      channelCatalogLoaded,
      channelInstances,
      channelTypeCatalog,
      filteredSessions,
      selectedSessionSource,
      t,
    ],
  );

  const buildPrimarySessionSections = useCallback(
    (sessionList: readonly DaemonSessionSummary[]) =>
      buildSessionSections(sessionList, {
        groups,
        organizationEnabled,
        selectedSessionSource,
        colorLabel: (color) => t(`sidebar.groupColor.${color}`),
        ungroupedLabel: t('sidebar.groupUngrouped'),
      }),
    [groups, organizationEnabled, selectedSessionSource, t],
  );

  const sessionSections = useMemo<SessionSection[]>(
    () => buildPrimarySessionSections(workingFold.scopedActive),
    [buildPrimarySessionSections, workingFold.scopedActive],
  );
  const fullSessionSectionIds = useMemo(
    () =>
      collectSessionSectionIds(
        buildPrimarySessionSections(sourceScopedSessions),
      ),
    [buildPrimarySessionSections, sourceScopedSessions],
  );

  useEffect(() => {
    const trackingSectionIds =
      selectedSessionSource === 'channel'
        ? fullChannelSectionIds
        : fullSessionSectionIds;
    if (selectedSessionSource === 'channel') {
      if (!channelCatalogLoaded) return;
      // The refetch for the new source retains the previous source's page
      // until it settles; wait for a page fetched for the channel source.
      if (settledSessionsSourceRef.current !== 'channel') return;
    } else {
      if (!sessionsCatalogReady) return;
      if (organizationEnabled && !groupsCatalogReady) return;
    }
    const unseenIds = trackingSectionIds.filter(
      (id) => !knownSessionSectionIdsRef.current.has(id),
    );
    const isInitialCatalog =
      awaitingInitialSessionCatalogBySourceRef.current[sessionSource];
    if (isInitialCatalog) {
      // An empty first catalog keeps the latch so the first real sections
      // still register as initial
      // — channel sessions are externally driven and can arrive while the
      // tab is open on an empty settle.
      if (trackingSectionIds.length === 0) return;
      awaitingInitialSessionCatalogBySourceRef.current[sessionSource] = false;
      for (const id of unseenIds) knownSessionSectionIdsRef.current.add(id);
      return;
    }
    if (unseenIds.length === 0) return;
    for (const id of unseenIds) knownSessionSectionIdsRef.current.add(id);
    // Brand-new sections that appear mid-session still start collapsed.
    setCollapsedSessionSectionIds((current) => {
      const next = new Set(current);
      for (const id of unseenIds) next.add(id);
      return next;
    });
  }, [
    groupsCatalogReady,
    channelCatalogLoaded,
    fullChannelSectionIds,
    fullSessionSectionIds,
    organizationEnabled,
    selectedSessionSource,
    sessionSource,
    sessionsCatalogReady,
  ]);

  useEffect(() => {
    replaceOwnedCollapsedSessionSectionIds(
      collapsedSessionSectionIds,
      isPrimaryCollapsedSectionId,
    );
  }, [collapsedSessionSectionIds]);

  const toggleSessionSection = useCallback((sectionId: string) => {
    setCollapsedSessionSectionIds((current) =>
      toggleSessionSectionId(current, sectionId),
    );
  }, []);

  const deleteCandidateLabel = deleteCandidate
    ? getCompactSessionLabel(deleteCandidate)
    : '';
  const groupMenuSelectedColor =
    groupMenu?.session.color &&
    SESSION_GROUP_COLORS.includes(groupMenu.session.color)
      ? groupMenu.session.color
      : null;
  const groupMenuSelectedGroupId =
    !groupMenuSelectedColor &&
    groupMenu?.session.groupId &&
    menuGroups.some((group) => group.id === groupMenu.session.groupId)
      ? groupMenu.session.groupId
      : null;
  const menuColorOptions =
    colorOptions.length > 0 ? colorOptions : SESSION_GROUP_COLORS;
  const groupMenuUngroupedSelected =
    groupMenuSelectedGroupId === null && groupMenuSelectedColor === null;
  const deleteGroupCandidateLabel = deleteGroupCandidate?.group.name ?? '';
  const groupColorChoices =
    colorOptions.length > 0 ? colorOptions : SESSION_GROUP_COLORS;
  const normalizedGroupColor = normalizeGroupColorInput(
    groupColor,
    groupColorChoices,
  );
  const customGroupColor = !groupColorChoices.includes(
    groupColor as DaemonSessionGroupPresetColor,
  );
  const canSaveGroup =
    groupName.trim().length > 0 &&
    normalizedGroupColor !== undefined &&
    !groupBusy;
  const groupEditorTitle =
    groupEditor?.mode === 'create'
      ? t('sidebar.groupCreate')
      : t('sidebar.groupRename');

  const buildAutofixMenuActions = useCallback(
    (
      session: DaemonSessionSummary,
    ): Array<{
      key: string;
      prNumber: number;
      label: string;
      kind: 'open' | 'resume' | 'start';
      run: () => void;
    }> => {
      if (!sessionActionItems.has('bindPr') || !autofixPrCtx) {
        return [];
      }
      // An archived session or one whose worktree was removed refuses direct
      // active-route dispatch, so it can neither run autofix in itself nor be
      // opened as a watch owner. The read-only status item pointing at a
      // *different* live owner stays available.
      const sessionUnavailable =
        session.isArchived === true ||
        session.worktree?.worktreeRemoved !== undefined;
      const sessionScope = resolveSessionWorkspaceScope(session);
      const sessionTargetCwd =
        nonEmptyCwd(sessionScope.cwd) ?? nonEmptyCwd(session.workspaceCwd);
      // Read the watch list belonging to this session's own workspace: primary
      // workspaces are keyed by '' in App's watch map, non-primary by ws.id.
      // Scanning all workspaces would admit a session that was moved out of the
      // clone that holds the watch.
      const sessionWatchList =
        sessionScope.kind === 'primary'
          ? autofixPrCtx.lists.get('')
          : sessionScope.kind === 'restricted' || sessionScope.kind === 'locked'
            ? autofixPrCtx.lists.get(sessionScope.workspace.id)
            : undefined;
      const watchStateReady = isAutofixWatchStateReady(
        autofixPrCtx,
        sessionTargetCwd,
      );
      const canStart = autofixPrCtx.canStartInWorkspace(sessionTargetCwd);
      const targetSessionId = session.sessionId.trim();
      return orderSessionPrsForDisplay(session.prs ?? []).flatMap<{
        key: string;
        prNumber: number;
        label: string;
        kind: 'open' | 'resume' | 'start';
        run: () => void;
      }>((pr, index) => {
        const decision = resolveSessionAutofixPrAction({
          prUrl: pr.url,
          prState: pr.state,
          sessionId: session.sessionId,
          sessionWorkspaceCwd: sessionTargetCwd,
          sessionUnavailable,
          watchIndex: autofixPrCtx.watchIndex,
          sessionWatchList,
          watchStateReady,
          canStartInWorkspace: canStart,
          fleetPaused: autofixPrCtx.fleet?.snapshot?.paused === true,
          resolveNativeWatchOwnerCwd: autofixPrCtx.resolveNativeWatchOwnerCwd,
        });
        if (!decision) return [];
        if (decision.kind === 'open') {
          const { entry } = decision;
          const statusText =
            entry.needsHumanCount > 0
              ? t('autofixPr.action.needsHuman', {
                  count: entry.needsHumanCount,
                })
              : entry.phase === 'fixing'
                ? t('autofixPr.action.fixing')
                : entry.phase === 'abandonedFix'
                  ? t('autofixPr.action.retrying')
                  : t('autofixPr.action.watching');
          return [
            {
              key: `${index}:open:${pr.url}`,
              prNumber: pr.number,
              label: t('autofixPr.menu.openWatch', {
                number: pr.number,
                status: statusText,
              }),
              kind: 'open' as const,
              run: () => {
                void autofixPrCtx.openWatch(entry).catch(() => undefined);
              },
            },
          ];
        }
        const fleet = autofixPrCtx.fleet;
        if (fleet?.preferences.strict) {
          return [
            {
              key: `${index}:strict:${pr.url}`,
              prNumber: pr.number,
              label: `${t('autofixPr.menu.start', { number: pr.number })} · ${t('watchFleet.option.strict')}`,
              kind: 'start' as const,
              run: () => {
                void fleet.startWatchNonPreemptive({
                  prUrl: pr.url,
                  prNumber: pr.number,
                  sessionId: targetSessionId,
                  workspaceCwd: sessionTargetCwd,
                  fallbackPrompt: decision.prompt,
                });
              },
            },
          ];
        }
        if (decision.kind === 'resume') {
          return [
            {
              key: `${index}:resume:${pr.url}`,
              prNumber: pr.number,
              label: t('autofixPr.menu.resume', { number: pr.number }),
              kind: 'resume' as const,
              run: () => {
                void autofixPrCtx.startInSession({
                  prompt: decision.prompt,
                  sessionId: targetSessionId,
                  workspaceCwd: sessionTargetCwd,
                  failureFallback: t('autofixPrWatches.resumeFailed'),
                });
              },
            },
          ];
        }
        return [
          {
            key: `${index}:start:${pr.url}`,
            prNumber: pr.number,
            label: t('autofixPr.menu.start', { number: pr.number }),
            kind: 'start' as const,
            run: () => {
              void autofixPrCtx.startInSession({
                prompt: decision.prompt,
                sessionId: targetSessionId,
                workspaceCwd: sessionTargetCwd,
              });
            },
          },
        ];
      });
    },
    [autofixPrCtx, resolveSessionWorkspaceScope, sessionActionItems, t],
  );

  const getParentSessionDetails = useParentSessionDetails({
    client: workspace.client,
    knownSessions: sessions,
    resolveWorkspaceScope: resolveSessionWorkspaceScope,
    lockedWorkspaceCwd,
    onOpenSession: handleLoadSession,
  });

  const getSessionStackDetails = useSessionStackDetails({
    untitledLabel: t('sidebar.untitledSession'),
    resolveWorkspaceScope: resolveSessionWorkspaceScope,
    lockedWorkspaceCwd,
    onOpenSession: handleLoadSession,
  });

  const liveWorkspaceCwd = useMemo(() => {
    const caps = workspace.capabilities ?? connection.capabilities;
    if (!caps) return undefined;
    try {
      return resolveLiveSessionWorkspaceCwd({
        ...caps,
        workspaces: [...workspaces],
      });
    } catch {
      return undefined;
    }
  }, [connection.capabilities, workspace.capabilities, workspaces]);

  const navigationBase = useWebShellNavigation()?.basePath;
  const { portableAction, importAction, portableDialog } = usePortableSessions({
    client: workspace.client,
    baseUrl: workspaceOrderScope,
    features: workspaceFeatures,
    workspaces: sidebarWorkspaces,
    allowTransfer: !lockedWorkspaceCwd && sessionActionItems.has('move'),
    getTransferredSessionOpener:
      sessionActionsOptions?.getTransferredSessionOpener,
    moveFollowStateRef,
    getSessionIdentity,
    onTransferred: currentSessionActive ? onSessionArchived : undefined,
    onOpenSession: handleLoadSession,
    onRefresh: sessionCatalogController.refreshWorkspace,
  });
  const buildSessionActions = useCallback(
    (
      session: DaemonSessionSummary,
      standalone: StandaloneSessionRowAdapter | undefined,
      {
        recent,
        touch,
        ambiguousId,
        returnFocusEl,
      }: {
        recent?: boolean;
        touch?: boolean;
        ambiguousId?: boolean;
        returnFocusEl?: HTMLElement | null;
      },
    ) => {
      const items: SessionActionSheetItem[] = [];
      const branchAction = !standalone && getBranchAction(session);
      if (branchAction) items.push(branchAction);
      const scope = resolveSessionWorkspaceScope(session);
      const identity = getIdentityForSession(session);
      const standaloneBusy = standalone
        ? standalone.busy || standalone.actionsBusy
        : false;
      const busy = standalone ? standaloneBusy : busySessionIds.has(identity);
      const isCurrent = standalone
        ? connection.sessionContext?.kind === 'standalone' &&
          connection.sessionId === session.sessionId
        : isCurrentSession(session);
      const running = hasLiveWork(session);
      const trusted = scope.kind !== 'unknown' && scope.kind !== 'untrusted';
      const isLiveSession =
        session.sourceType === 'qwen-live' ||
        (trusted &&
          workspaces.some(
            (entry) => entry.cwd === scope.cwd && entry.kind === 'live',
          ));
      const copyLinkAllowed =
        sessionActionItems.has('copyLink') &&
        navigationBase !== undefined &&
        typeof window !== 'undefined' &&
        isPageOriginDaemon(workspace.baseUrl) &&
        (lockedWorkspaceCwd
          ? !standalone && trusted && scope.cwd === lockedWorkspaceCwd
          : standalone || trusted);
      if (copyLinkAllowed) {
        let target: SessionUrlTarget | undefined;
        let allowUnscopedPrimary = false;
        if (standalone) {
          target = { sessionId: session.sessionId, context: 'standalone' };
        } else if (isLiveSession) {
          if (liveWorkspaceCwd !== undefined && scope.cwd === liveWorkspaceCwd)
            target = { sessionId: session.sessionId, context: 'live' };
        } else {
          const workspaceId =
            scope.kind === 'primary'
              ? registeredPrimaryWorkspace?.id
              : scope.kind === 'restricted' || scope.kind === 'locked'
                ? scope.workspace.id
                : undefined;
          if (
            workspaceId &&
            workspaces.filter((entry) => entry.id === workspaceId).length === 1
          ) {
            target = { sessionId: session.sessionId, workspaceId };
          } else if (
            !workspaceCatalogAdvertised &&
            scope.kind === 'primary' &&
            primaryWorkspaceCwd
          ) {
            target = { sessionId: session.sessionId };
            allowUnscopedPrimary = true;
          }
        }
        let pageUrl: URL | undefined;
        try {
          pageUrl = new URL(window.location.href);
        } catch {
          pageUrl = undefined;
        }
        const link =
          pageUrl && target
            ? buildSessionLink(pageUrl, target, navigationBase, {
                allowUnscopedPrimary,
              })
            : undefined;
        if (link)
          items.push({
            id: 'copyLink',
            label: t('sidebar.copySessionLink'),
            onSelect: () => {
              const root = sidebarRef.current?.closest('[data-web-shell-root]');
              void writeClipboardText(link).then(
                () =>
                  requestToast('success', t('sidebar.sessionLinkCopied'), root),
                () =>
                  requestToast(
                    'error',
                    t('sidebar.sessionLinkCopyFailed'),
                    root,
                  ),
              );
            },
          });
      }
      // Split accepts only a bare ID, unlike metadata operations.
      const conflictsPrimary =
        scope.kind !== 'primary' &&
        (sessions.some((entry) => entry.sessionId === session.sessionId) ||
          primaryPinnedSessions.some(
            (entry) => entry.sessionId === session.sessionId,
          ));
      const collidesStandalone =
        !standalone && standaloneSessionIds.has(session.sessionId);
      if (
        !standalone &&
        !ambiguousId &&
        !conflictsPrimary &&
        !collidesStandalone &&
        (!recent || scope.kind === 'primary') &&
        (session.sessionId !== connection.sessionId || isCurrent) &&
        canUseWorkspaceQualifiedActions(scope) &&
        isSplitViewSessionSource(session.sourceType) &&
        canOpenSplitView &&
        onAddSessionToSplitView &&
        sessionActionItems.has('split')
      ) {
        const reason = splitSessionIds?.includes(session.sessionId)
          ? t('sidebar.splitAlreadyOpen')
          : (splitSessionIds?.length ?? 0) >= MAX_SPLIT_PANES
            ? t('sidebar.splitAtCapacity', { max: MAX_SPLIT_PANES })
            : isCurrent && !splitSessionIds
              ? t('sidebar.splitCurrentDisabled')
              : undefined;
        items.push({
          id: 'split',
          label: t('sidebar.addToSplitView'),
          disabled: busy || Boolean(reason),
          disabledTitle: reason,
          onSelect: () => onAddSessionToSplitView(session.sessionId),
        });
      }
      const forkAction = buildForkToManagedAction(
        session,
        scope,
        {
          standalone: Boolean(standalone),
          isLiveSession,
          trusted,
          busy,
          allowed: sessionActionItems.has('forkToManaged'),
          label: t('sidebar.forkToManaged'),
        },
        onForkSessionToManaged,
      );
      if (forkAction) items.push(forkAction);
      if (
        standalone
          ? sessionActionItems.has('rename')
          : canRenameSession(session)
      ) {
        items.push({
          id: 'rename',
          label: t('sidebar.rename'),
          disabled: busy,
          opensDialog: true,
          onSelect: () => {
            if (standalone) standalone.onRename();
            else if (touch) openRenameDialog(session);
            else handleRenameFromMenu(session, recent);
          },
        });
      }
      if (!standalone && canOrganizeSession(session, 'pin'))
        items.push({
          id: 'pin',
          label: session.isPinned ? t('sidebar.unpin') : t('sidebar.pin'),
          disabled: busy,
          onSelect: () => handleTogglePin(session),
        });
      if (!standalone && canOrganizeSession(session, 'group')) {
        const color =
          session.color && SESSION_GROUP_COLORS.includes(session.color)
            ? session.color
            : undefined;
        const catalog =
          scope.kind === 'primary'
            ? groups
            : scope.cwd
              ? (liveStateGroupCatalogs.get(scope.cwd)?.groups ??
                (menuGroupsWorkspaceCwd === scope.cwd ? menuGroups : undefined))
              : undefined;
        const activeGroup = !color
          ? catalog?.find((entry) => entry.id === session.groupId)
          : undefined;
        items.push({
          id: 'group',
          label: t('sidebar.sessionGroup'),
          disabled: busy,
          opensGroupSubpage: true,
          trailingLabel: color
            ? t(`sidebar.groupColor.${color}`)
            : activeGroup?.name,
          trailingColor: color ?? activeGroup?.color,
          onSelect: () => undefined,
        });
      }
      if (!standalone && getMoveTargets(session).length)
        items.push({
          id: 'move',
          label: t('sidebar.moveToWorkspace'),
          disabled: busy || running || moveSubmitting,
          disabledTitle: running ? t('sidebar.moveRunningDisabled') : undefined,
          opensDialog: true,
          onSelect: () => {
            setMoveError(undefined);
            setMoveCandidate(session);
          },
        });
      if (
        !standalone &&
        trusted &&
        !isLiveSession &&
        !isScheduledTaskSession(session)
      ) {
        if (!ambiguousId) {
          const transfer = portableAction(
            'transfer',
            session,
            busy || running || moveSubmitting,
            () =>
              touch ? (returnFocusEl ?? null) : groupMenuTriggerRef.current,
          );
          if (transfer) items.push(transfer);
        }
        if (sessionActionItems.has('export')) {
          const bundle = portableAction('export', session, busy || running);
          if (bundle) items.push(bundle);
        }
      }
      const bindPrItem: SessionActionSheetItem | null =
        !standalone &&
        sessionActionItems.has('bindPr') &&
        canMutateSessionMetadata(session)
          ? {
              id: 'bindPr',
              label: t('sessionsOverview.bindPr'),
              disabled: busy,
              opensDialog: true,
              onSelect: () => handleBindPrFromMenu(session),
            }
          : null;
      const autofixActions =
        !standalone && trusted ? buildAutofixMenuActions(session) : [];
      const toAutofixItem = (
        action: (typeof autofixActions)[number],
      ): SessionActionSheetItem => ({
        key: action.key,
        id:
          action.kind === 'open'
            ? 'autofixOpen'
            : action.kind === 'resume'
              ? 'autofixResume'
              : 'autofixStart',
        label: action.label,
        disabled: busy,
        onSelect: action.run,
      });
      if (autofixActions.length >= 2) {
        const subActions: SessionActionSheetItem[] = [
          ...autofixActions.map(toAutofixItem),
          ...(bindPrItem ? [bindPrItem] : []),
        ];
        items.push({
          id: 'pullRequests',
          label: t('sidebar.pullRequests'),
          disabled: busy,
          trailingLabel: `#${autofixActions[0].prNumber} +${autofixActions.length - 1}`,
          subActions,
          subpageId: 'pullRequests',
          onSelect: () => undefined,
        });
      } else {
        if (bindPrItem) items.push(bindPrItem);
        for (const action of autofixActions) items.push(toAutofixItem(action));
      }
      if (
        sessionActionItems.has('export') &&
        (standalone || getActiveExportScope(session))
      )
        items.push({
          id: 'export',
          label: t('sidebar.export'),
          disabled: standalone
            ? standaloneBusy
            : exportingSessionIds.has(identity),
          onSelect: standalone
            ? standalone.onExport
            : () => handleExportSession(session),
        });
      if (
        sessionActionItems.has('archive') &&
        (standalone
          ? standalone.onArchive
          : session.sourceType !== 'qwen-live' &&
            canMutateSessionArchive(session))
      )
        items.push({
          id: 'archive',
          label: t('sidebar.archive'),
          disabled: busy || isCurrent || running,
          disabledTitle: isCurrent
            ? t('sidebar.archiveCurrentDisabled')
            : running
              ? t('sidebar.archiveRunningDisabled')
              : undefined,
          onSelect: standalone
            ? () => standalone.onArchive?.()
            : () => handleArchive(session),
        });
      if (
        standalone
          ? sessionActionItems.has('delete')
          : canShowDeleteSession(session)
      ) {
        const blocked = sessionBlocksDelete(session, isCurrent);
        items.push({
          id: 'delete',
          label: t('sidebar.delete'),
          disabled: busy || Boolean(standalone && isCurrent) || blocked,
          disabledTitle:
            standalone && isCurrent
              ? t('sidebar.currentStandaloneDeleteDisabled')
              : isCurrent && running
                ? t('sidebar.currentDeleteDisabled')
                : blocked
                  ? t('sidebar.deleteRunningDisabled')
                  : undefined,
          destructive: true,
          opensDialog: true,
          onSelect: standalone
            ? standalone.onDelete
            : () => handleDeleteSession(session),
        });
      }
      return items;
    },
    [
      getBranchAction,
      resolveSessionWorkspaceScope,
      getIdentityForSession,
      busySessionIds,
      connection.sessionContext?.kind,
      connection.sessionId,
      isCurrentSession,
      sessionActionItems,
      navigationBase,
      workspace.baseUrl,
      lockedWorkspaceCwd,
      liveWorkspaceCwd,
      workspaces,
      workspaceCatalogAdvertised,
      primaryWorkspaceCwd,
      registeredPrimaryWorkspace?.id,
      t,
      canOpenSplitView,
      onAddSessionToSplitView,
      onForkSessionToManaged,
      canUseWorkspaceQualifiedActions,
      sessions,
      primaryPinnedSessions,
      standaloneSessionIds,
      splitSessionIds,
      canRenameSession,
      openRenameDialog,
      handleRenameFromMenu,
      canOrganizeSession,
      handleTogglePin,
      groups,
      liveStateGroupCatalogs,
      menuGroups,
      menuGroupsWorkspaceCwd,
      getMoveTargets,
      moveSubmitting,
      portableAction,
      canMutateSessionMetadata,
      handleBindPrFromMenu,
      buildAutofixMenuActions,
      getActiveExportScope,
      exportingSessionIds,
      handleExportSession,
      canMutateSessionArchive,
      handleArchive,
      canShowDeleteSession,
      handleDeleteSession,
    ],
  );

  const showOverview =
    projectFeaturesEnabled &&
    canOpenSessionsOverview &&
    footerItems.has('sessionsOverview');
  const renderSessionRow = useCallback(
    (
      session: DaemonSessionSummary,
      options: {
        isArchived?: boolean;
        renameFormDisabled?: boolean;
        searchSnippet?: string | undefined;
        standalone?: StandaloneSessionRowAdapter;
        stack?: SessionStackInfo;
        stackPageSessions?: readonly DaemonSessionSummary[];
        tree?: SessionTreeRenderOptions;
        recent?: boolean;
        ambiguousId?: boolean;
        taskLabel?: string;
      } = {},
    ) => {
      const {
        isArchived = false,
        renameFormDisabled = false,
        searchSnippet,
        standalone,
        tree,
        recent,
        taskLabel,
      } = options;
      const sessionIdentity = getIdentityForSession(session);
      const liveStarting =
        livePresence?.state === 'starting' &&
        (livePresence.coordinator?.sessionId === session.sessionId ||
          (livePresence.callId !== undefined &&
            session.sourceId === `realtime_voice:${livePresence.callId}`));
      const label = getSessionLabel(session, t('sidebar.untitledSession'));
      const stamp = sessionSortStamp(
        session,
        recent ? recencySort : sessionSort,
      );
      const time = stamp ? formatDateTime(stamp) : '';
      const busy = standalone?.busy ?? busySessionIds.has(sessionIdentity);
      const exporting =
        standalone?.busy ?? exportingSessionIds.has(sessionIdentity);
      const archivedActionsBusy = busy || (standalone?.actionsBusy ?? false);
      const completedUnread =
        !standalone &&
        !isCurrentSession(session) &&
        completedUnreadIds.has(sessionIdentity);
      // Pinned group members also render in the Pinned section; callers
      // suppress the rename form on the duplicate row so only one input can
      // mount — a rival input's autofocus would blur this one and its blur
      // handler would cancel the rename.
      const isEditing =
        !standalone &&
        editingRecent === Boolean(recent) &&
        !renameFormDisabled &&
        editingSessionIdentity === sessionIdentity;
      const gitIcon = session.branch ? (
        <GitBranchIcon aria-label={session.branch.name} />
      ) : null;
      const gitTitle = session.branch?.name;
      const showTaskMarker = !taskLabel && isScheduledTaskSession(session);
      const scheduledTaskMarker = showTaskMarker ? (
        <span
          className={styles.sessionSourceIcon}
          data-web-shell-scheduled-task-session
        >
          <CalendarClockIcon aria-label={t('sidebar.scheduledTasks')} />
        </span>
      ) : null;
      const hasPrBadge =
        session.prs?.some((pr) => isExternalOpenUrl(pr.url)) ?? false;
      const worktreeLabel =
        session.worktree?.branch || session.worktree?.slug || undefined;
      const stackInfo = tree ? tree.stack : options.stack;
      const detailsStack = stackInfo ?? stacksByIdentity.get(sessionIdentity);
      const stackPositionLabel = stackInfo
        ? t('sidebar.sessionStackPosition', {
            position: stackInfo.stackPosition,
            count: stackInfo.stackSize,
          })
        : undefined;
      const stackMarker = stackInfo ? (
        <span
          className={styles.sessionStackBadge}
          data-web-shell-session-stack={`${stackInfo.stackPosition}/${stackInfo.stackSize}`}
          role="img"
          aria-label={stackPositionLabel}
        >
          <span aria-hidden="true" title={stackPositionLabel}>
            {stackInfo.stackPosition}/{stackInfo.stackSize}
          </span>
        </span>
      ) : null;
      const prBadge = (
        <SessionPrBadge
          prs={session.prs ?? []}
          sessionId={session.sessionId}
          compact
          watchIconOnly
          onOpenPrConsole={prConsoleOpener(session)}
        />
      );
      // Completed goals render no marker, matching the Goals listings' filter.
      const hasGoalMarker = hasVisibleGoal(session.goal);
      // Archived rows do not open on click, so their marker is a pure
      // indicator; the active row below renders the button variant.
      const goalMarker =
        hasGoalMarker && session.goal ? (
          <SessionGoalMarker goal={session.goal} />
        ) : null;
      const resolvedCwd =
        nonEmptyCwd(getSessionWorkspaceCwd(session)) ?? session.workspaceCwd;
      const detailsReadOnly =
        Boolean(standalone) ||
        resolveSessionWorkspaceScope(session).kind === 'untrusted';
      const actions = buildSessionActions(session, standalone, options);
      const showRename = actions.some((item) => item.id === 'rename');
      const withDetails = (row: ReactElement) => (
        <Fragment key={sessionIdentity}>
          {sessionActionItems.has('details') ? (
            <SessionDetailsTooltip
              sidebarRow
              session={{
                ...session,
                ...(isArchived ? { isArchived: true } : {}),
                workspaceCwd: resolvedCwd,
              }}
              workspaceLabel={standalone ? t('sidebar.noWorkspace') : undefined}
              parentSession={getParentSessionDetails(
                session,
                resolvedCwd,
                detailsReadOnly,
              )}
              childSessionCount={tree?.childCount || undefined}
              stack={getSessionStackDetails(
                session,
                detailsStack,
                resolvedCwd,
                detailsReadOnly,
              )}
              label={label}
              time={time}
              completedUnread={completedUnread}
              onRefreshPr={getSessionPrRefreshAction(session, {
                standalone: Boolean(standalone),
              })}
              prActions={getSessionPrActions(session, {
                standalone: Boolean(standalone),
              })}
              onOpenPrConsole={prConsoleOpener(session)}
              onLoadTitleHistory={loadTitleHistory(session)}
              onOpenTitleHistory={
                showRename && !standalone
                  ? () => openRenameDialog(session)
                  : undefined
              }
              readOnly={detailsReadOnly}
              // The starting spinner outranks the run dots, not the
              // actionable approval/question cues.
              statusLabel={
                liveStarting &&
                !session.isWaitingForPermission &&
                !session.isWaitingForUserQuestion
                  ? t('live.state.starting')
                  : undefined
              }
              suppressStatusDot={liveStarting}
            >
              {row}
            </SessionDetailsTooltip>
          ) : (
            row
          )}
        </Fragment>
      );
      const renameEditor = isEditing ? (
        <SessionRenameEditor
          label={label}
          initialName={renameDraftsRef.current.get(sessionIdentity) ?? label}
          onDraftChange={(value) => {
            renameDraftsRef.current.set(sessionIdentity, value);
          }}
          onCommit={saveRename}
          onCancel={cancelRename}
          onSuggestTitle={suggestTitle(session)}
          onSuggestError={onError}
        />
      ) : null;
      if (isArchived) {
        const archivedExportWorkspaceCwd =
          getArchivedExportWorkspaceCwd(session);
        const showArchivedExport = standalone
          ? sessionActionItems.has('export')
          : sessionActionItems.has('export') &&
            Boolean(archivedExportWorkspaceCwd);
        const showArchivedUnarchive = standalone
          ? sessionActionItems.has('archive') && Boolean(standalone.onUnarchive)
          : canUnarchiveSession(session);
        const showArchivedDelete = standalone
          ? sessionActionItems.has('delete')
          : canDeleteSession(session);
        const showArchivedRename = standalone
          ? sessionActionItems.has('rename')
          : canRenameSession(session);
        const showArchivedMore = showArchivedRename || showArchivedDelete;
        const archivedActionCount =
          Number(showArchivedExport) +
          Number(showArchivedUnarchive) +
          Number(showArchivedMore);
        const archivedTimestamp = resolveArchivedSessionTimestamp(
          session,
          effectiveArchivedSort,
        );
        const archivedTime = archivedTimestamp
          ? formatArchivedTimestamp(archivedTimestamp.iso, language)
          : '';
        const archivedTimeDisplay =
          archivedTimestamp && archivedTime
            ? t(ARCHIVED_TIMESTAMP_LABEL_KEYS[archivedTimestamp.kind], {
                time: archivedTime,
              })
            : '';
        const hasArchivedCardMeta = Boolean(
          hasPrBadge || goalMarker || scheduledTaskMarker || gitIcon,
        );
        return withDetails(
          <div
            className={cx(
              styles.sessionRow,
              styles.archivedRow,
              styles.archivedCardRow,
              busy && styles.busySession,
            )}
            data-has-meta={hasArchivedCardMeta ? 'true' : undefined}
            onMouseEnter={(event) =>
              measureSessionTitleScroll(event.currentTarget)
            }
          >
            {isEditing ? (
              <div className={styles.archivedCardTitle}>{renameEditor}</div>
            ) : (
              <span
                className={cx(styles.sessionText, styles.archivedCardTitle)}
                data-web-shell-session-title
              >
                <span className={styles.sessionTextInner}>{label}</span>
              </span>
            )}
            <div className={styles.archivedCardMeta}>
              {prBadge}
              {goalMarker}
              {scheduledTaskMarker}
              {gitIcon && (
                <span className={styles.sessionGitIcon} title={gitTitle}>
                  {gitIcon}
                </span>
              )}
            </div>
            {archivedTimestamp && archivedTimeDisplay && (
              <time
                className={styles.archivedCardTime}
                dateTime={archivedTimestamp.iso}
                title={t(
                  ARCHIVED_TIMESTAMP_LABEL_KEYS[archivedTimestamp.kind],
                  {
                    time: formatDateTime(archivedTimestamp.iso),
                  },
                )}
              >
                {archivedTimeDisplay}
              </time>
            )}
            {archivedActionCount > 0 && (
              <div
                className={styles.archivedCardActions}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
              >
                {showArchivedExport && (
                  <button
                    className={styles.archivedIconAction}
                    type="button"
                    disabled={standalone ? archivedActionsBusy : exporting}
                    aria-label={t('sidebar.export')}
                    title={t('sidebar.export')}
                    onClick={() => {
                      if (standalone) standalone.onExport();
                      else handleExportSession(session);
                    }}
                  >
                    <DownloadIcon size={15} strokeWidth={1.4} />
                  </button>
                )}
                {showArchivedMore && (
                  <SessionMenu onOpenChange={handleSessionMenuOpenChange}>
                    <DropdownMenuTrigger asChild>
                      <button
                        className={styles.archivedIconAction}
                        type="button"
                        aria-label={t('sidebar.moreActions')}
                        title={t('sidebar.moreActions')}
                      >
                        <EllipsisVerticalIcon size={15} strokeWidth={1.4} />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="end"
                      className="w-auto min-w-40"
                      style={SESSION_MENU_PORTAL_STYLE}
                      onPointerDownOutside={handleSessionMenuPointerDownOutside}
                      onCloseAutoFocus={handleSessionMenuCloseAutoFocus}
                    >
                      <DropdownMenuGroup>
                        {showArchivedRename && (
                          <DropdownMenuItem
                            disabled={archivedActionsBusy}
                            onSelect={() => {
                              if (standalone) standalone.onRename();
                              else handleRenameFromMenu(session);
                            }}
                          >
                            <PencilIcon />
                            {t('sidebar.rename')}
                          </DropdownMenuItem>
                        )}
                        {showArchivedDelete && (
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={archivedActionsBusy}
                            onSelect={() => {
                              if (standalone) standalone.onDelete();
                              else handleDeleteSession(session);
                            }}
                          >
                            <Trash2Icon />
                            {t('sidebar.delete')}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuGroup>
                    </DropdownMenuContent>
                  </SessionMenu>
                )}
                {showArchivedUnarchive && (
                  <button
                    className={styles.archivedRestoreButton}
                    type="button"
                    disabled={archivedActionsBusy}
                    aria-label={t('sidebar.unarchive')}
                    title={t('sidebar.unarchive')}
                    onClick={() => {
                      if (standalone) standalone.onUnarchive?.();
                      else handleUnarchive(session);
                    }}
                  >
                    {t('sidebar.unarchive')}
                  </button>
                )}
              </div>
            )}
          </div>,
        );
      }

      const recentKey = JSON.stringify([
        standalone ? undefined : resolvedCwd,
        session.sessionId,
      ]);
      if (selectionMode && !standalone) {
        const checked = selectedSessions.has(sessionIdentity);
        const disabled = busy || bulkWorking || !isSessionSelectable(session);
        return (
          <SelectableSessionRow
            key={sessionIdentity}
            session={session}
            identity={sessionIdentity}
            workspaceRowKey={recent ? undefined : recentKey}
            prBadge={hasPrBadge ? prBadge : null}
            context={
              <SelectionContext
                session={session}
                current={isCurrentSession(session)}
                workspace={
                  workspaces && workspaces.length > 1 && resolvedCwd
                    ? workspaceLabelForCwd(resolvedCwd, workspaces)
                    : undefined
                }
                blocked={busy || !canBulkDeleteSession(session)}
              />
            }
            checked={checked}
            disabled={disabled}
            tree={tree}
            onRefresh={refreshSelectedSession}
            onToggle={() =>
              setSelectedSessions((previous) => {
                const next = new Map(previous);
                if (next.has(sessionIdentity)) next.delete(sessionIdentity);
                else next.set(sessionIdentity, session);
                return next;
              })
            }
          />
        );
      }

      const isCurrent = standalone
        ? connection.sessionContext?.kind === 'standalone' &&
          connection.sessionId === session.sessionId
        : isCurrentSession(session);
      const rowIdentity = standalone
        ? JSON.stringify(['standalone', session.sessionId])
        : sessionIdentity;
      const isSelected = currentSessionActive && isCurrent;
      const openRow = () => {
        if (isCurrent && !connection.error && standalone) {
          runNavigationWithGuard(() => onSelectCurrentSession?.());
        } else if (standalone) standalone.onOpen();
        else
          handleLoadSession(
            session.sessionId,
            session.workspaceCwd,
            session.artifactCount,
          );
      };
      const {
        sessionWorkActive,
        running,
        backgroundRunning,
        needsUserInput,
        attention,
        busyLabel,
        needsContinuation,
        retryingBadge,
        statusIconKind,
        showUnread,
        secondaryStatusBadge,
        dotLabel: statusLabel,
      } = deriveSidebarRowStatus(session, completedUnread, liveStarting, t);
      const removedWorktree = getSidebarRemovedWorktree(
        session,
        running,
        liveStarting,
        attention,
      );
      const bgStatus = classifySessionBackgroundState(session);
      const bgTagVariant = getSidebarBackgroundTagVariant({
        status: bgStatus,
        useActionSheet,
        detailed,
        hasAttention: Boolean(
          session.isWaitingForPermission || session.isWaitingForUserQuestion,
        ),
        liveStarting,
      });
      const backgroundIconOnly =
        mobileOpen && bgTagVariant === 'background-only';
      const trailingTag =
        backgroundIconOnly || (isEditing && showRename) ? null : bgTagVariant;
      const leadingIcon =
        trailingTag === 'background-only' && statusIconKind === 'background'
          ? null
          : statusIconKind;
      const dotLabel = backgroundIconOnly
        ? t('bgStatus.sidebar.bgOnlyAria')
        : trailingTag === 'concurrent' && leadingIcon === 'running'
          ? t('sidebar.running')
          : statusLabel;
      // Either the leading icon or the trailing tag already names background work.
      const rowSecondaryStatusBadge =
        bgTagVariant && secondaryStatusBadge?.kind === 'background'
          ? undefined
          : secondaryStatusBadge;
      const inlineActions = recent
        ? []
        : (['pin', 'rename', 'export', 'delete'] as const).flatMap((id) =>
            inlineActionItems.has(id)
              ? actions.filter((item) => item.id === id)
              : [],
          );
      const menuActions = actions.filter(
        (item) => !inlineActions.includes(item),
      );
      const showMoreActions = menuActions.length > 0;
      const sessionActionCount =
        (recent ? 2 : inlineActions.length) + Number(showMoreActions);
      const touchActionSheetAvailable =
        actions.length > 0 || sessionActionItems.has('details');
      const openRowActionSheet = (triggerEl?: HTMLElement | null) => {
        invalidateGroupCatalogRequests();
        rowMenuAnchor.holdActionSheet(session.sessionId, tree);
        setActionSheetTarget({
          session,
          identity: rowIdentity,
          standalone,
          recent,
          ambiguousId: options.ambiguousId,
          workspaceLabel: standalone ? t('sidebar.noWorkspace') : undefined,
          childSessionCount: tree?.childCount || undefined,
          stack: stackInfo,
          returnFocusEl: triggerEl ?? null,
        });
      };
      const activeGoalMarker =
        hasGoalMarker && session.goal ? (
          <SessionGoalMarker goal={session.goal} onOpen={openRow} />
        ) : null;
      const activePrBadge = (
        <>
          {hasPrBadge && !detailsReadOnly && !options.ambiguousId && (
            <SessionRetargetShortcut
              sessions={
                options.stackPageSessions ??
                (isPrimaryStackSession(session)
                  ? sourceScopedSessions
                  : secondaryActiveSessions)
              }
              pinnedSessions={pinnedSessions}
              session={session}
              onOpen={openRow}
            />
          )}
          <SessionPrBadge
            prs={session.prs ?? []}
            sessionId={session.sessionId}
            compact
            watchIconOnly
            onOpenPrConsole={prConsoleOpener(session)}
            onActivate={
              useActionSheet &&
              touchActionSheetAvailable &&
              sessionActionItems.has('details')
                ? openRowActionSheet
                : undefined
            }
          />
        </>
      );
      const details =
        detailed && !searchSnippet && !isEditing
          ? {
              activity: relativeTimeLabels(stamp || '', t, activityNow),
              branch: session.branch?.name,
            }
          : undefined;
      // Interactive controls and structural pills right before the meta slot
      // need the slot held at the hover actions' width at rest so hover reveal
      // never slides them under the pointer. In detailed rows PR, goal, and
      // stack badges move to the second line, leaving only the tree toggle and
      // background tag adjacent to the slot.
      const reserveActionsWidth =
        Boolean(trailingTag) ||
        (details
          ? Boolean(tree && tree.childCount > 0)
          : hasPrBadge ||
            hasGoalMarker ||
            Boolean(stackInfo) ||
            Boolean(tree && tree.childCount > 0));
      const isMobileTwoLineRow =
        useActionSheet &&
        hasMobileSecondaryMeta({
          hasPrBadge,
          goalMarker: activeGoalMarker,
          scheduledTaskMarker,
          worktreeLabel,
        });
      const canMove = actions.some(
        (item) => item.id === 'move' && !item.disabled,
      );
      return withDetails(
        <SessionRowContainer
          {...(!isEditing &&
            !detailsReadOnly &&
            sessionDragProps(session, canMove))}
          // Always allow touch long-press on actionable rows (useLongPress
          // ignores mouse pointers) so hybrid-pointer iPads with an attached
          // trackpad still get long-press when tapped by hand.
          longPressEnabled={!isEditing && touchActionSheetAvailable}
          onLongPress={(rowEl) => {
            const trigger =
              Array.from(
                rowEl.querySelectorAll<HTMLElement>(
                  `.${styles.sessionActions} button`,
                ),
              ).at(-1) ?? rowEl;
            openRowActionSheet(trigger);
          }}
          className={cx(
            details
              ? styles.detailedRow
              : (isMobileTwoLineRow || (removedWorktree && !isEditing)) &&
                  styles.sessionRowTwoLine,
            tree && tree.depth > 0 && styles.sessionTreeRow,
            tree &&
              (tree.depth > 0 || tree.childCount > 0) &&
              !useActionSheet &&
              !detailed &&
              styles.compactTreeRow,
            session.isPinned && styles.pinnedSession,
            busy && styles.busySession,
          )}
          data-focus-key={recent ? recentKey : undefined}
          data-workspace-row={recent ? undefined : recentKey}
          data-session-tree-depth={tree ? tree.depth : undefined}
          data-session-tree-last-child={tree?.isLastChild ? 'true' : undefined}
          data-has-tree-toggle={
            tree && tree.childCount > 0 ? 'true' : undefined
          }
          scrollTitle={false}
          active={isSelected}
          running={running && !backgroundRunning}
          onClick={openRow}
          onDoubleClick={(event) => {
            // Interactive descendants own double-click; it must not become a
            // title-rename gesture when a menu is reopened quickly.
            if (
              isTouchActions ||
              recent ||
              !showRename ||
              (event.target instanceof Element &&
                event.target.closest(
                  'button, a[href], input, textarea, select',
                ))
            ) {
              event.stopPropagation();
              return;
            }
            if (standalone) standalone.onRename();
            else startRename(session);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              openRow();
            }
          }}
          {...treeRowFocusHandlers<HTMLDivElement>(tree)}
          status={
            liveStarting ? (
              <LoaderCircleIcon
                className={styles.liveSessionSpinner}
                role="img"
                aria-label={
                  running
                    ? `${t('live.state.starting')} · ${busyLabel}`
                    : t('live.state.starting')
                }
                data-live-starting-session
              />
            ) : leadingIcon ? (
              <SessionStatusIcon
                kind={leadingIcon}
                label={dotLabel}
                title={attention?.full ?? dotLabel}
                decorative={!dotLabel}
                rowHooks
                hasActivePrompt={session.hasActivePrompt}
                sessionWorkActive={sessionWorkActive}
                backgroundRunning={backgroundRunning}
              />
            ) : null
          }
        >
          {isEditing && showRename ? (
            renameEditor
          ) : (
            <>
              <SessionTitle
                {...getScheduledTaskRunTitle(label, taskLabel)}
                desktop={!useActionSheet}
                snippet={searchSnippet}
              />
              <SessionTreeToggleButton
                tree={tree}
                className={styles.sessionTreeToggle}
                dotClassName={styles.sessionTreeCountBadgeDot}
              />
              <SessionRowMeta
                backgroundTag={
                  trailingTag && (
                    <SessionBackgroundTag
                      variant={trailingTag}
                      iconOnly={Boolean(mobileOpen)}
                    />
                  )
                }
                details={details}
                useActionSheet={useActionSheet}
                reserveActionsWidth={reserveActionsWidth}
                actionsWidthPx={
                  useActionSheet
                    ? Number(touchActionSheetAvailable) *
                      (isUltraNarrowHost ? 26 : 36)
                    : sessionActionCount * 26
                }
                hasPrBadge={hasPrBadge}
                prBadge={activePrBadge}
                goalMarker={activeGoalMarker}
                scheduledTaskMarker={scheduledTaskMarker}
                attention={attention}
                needsUserInput={Boolean(needsUserInput)}
                retryingBadge={retryingBadge}
                secondaryStatusBadge={rowSecondaryStatusBadge}
                needsContinuation={needsContinuation}
                continuationLabel={t('sidebar.continuationNeeded')}
                continuationShortLabel={t('sidebar.continuationNeededShort')}
                running={running}
                leftShowsRunningStatus={!showUnread}
                busyLabel={busyLabel}
                gitIcon={gitIcon}
                gitTitle={gitTitle}
                worktreeLabel={worktreeLabel}
                stackMarker={stackMarker}
                actionsContent={
                  <>
                    {useActionSheet && touchActionSheetAvailable && (
                      <div
                        className={styles.sessionActions}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <button
                          className={styles.sessionActionButton}
                          type="button"
                          aria-label={t('sidebar.moreActions')}
                          title={t('sidebar.moreActions')}
                          aria-expanded={
                            actionSheetTarget?.identity === rowIdentity
                          }
                          onClick={(event) =>
                            openRowActionSheet(event.currentTarget)
                          }
                        >
                          <EllipsisVerticalIcon />
                        </button>
                      </div>
                    )}
                    {!useActionSheet && sessionActionCount > 0 && (
                      <SessionActionsSlot>
                        {recent &&
                          (['pin', 'archive'] as const).map((id) => {
                            const action = actions.find(
                              (item) => item.id === id,
                            );
                            const Icon = id === 'pin' ? PinIcon : ArchiveIcon;
                            const label = action?.label ?? t(`sidebar.${id}`);
                            const disabledTitle =
                              standalone && id === 'pin'
                                ? t('sidebar.standalonePinUnavailable')
                                : action?.disabled
                                  ? (action.disabledTitle ??
                                    t('sidebar.actionBusy'))
                                  : label;
                            return (
                              <button
                                key={id}
                                type="button"
                                className={styles.sessionActionButton}
                                disabled={!action || action.disabled}
                                aria-label={label}
                                title={disabledTitle}
                                onClick={action?.onSelect}
                              >
                                <Icon size={16} strokeWidth={1.2} />
                              </button>
                            );
                          })}
                        {inlineActions.map((action) => {
                          const Icon =
                            action.id === 'pin'
                              ? PinIcon
                              : action.id === 'rename'
                                ? PencilIcon
                                : action.id === 'export'
                                  ? DownloadIcon
                                  : Trash2Icon;
                          return (
                            <button
                              key={action.id}
                              className={cx(
                                styles.sessionActionButton,
                                action.id === 'pin' &&
                                  session.isPinned &&
                                  styles.activeSessionActionButton,
                              )}
                              type="button"
                              disabled={action.disabled}
                              aria-label={action.label}
                              title={
                                action.disabled
                                  ? (action.disabledTitle ??
                                    t('sidebar.actionBusy'))
                                  : action.label
                              }
                              onClick={action.onSelect}
                              style={
                                action.destructive && !action.disabled
                                  ? { color: 'var(--destructive, #dc2626)' }
                                  : undefined
                              }
                            >
                              <Icon size={16} strokeWidth={1.2} />
                            </button>
                          );
                        })}
                        {showMoreActions ? (
                          <SessionMenu
                            onOpenChange={handleSessionMenuOpenChange}
                            rowAnchor={{
                              open: () =>
                                rowMenuAnchor.open(session.sessionId, tree),
                              release: (token) => rowMenuAnchor.release(token),
                            }}
                          >
                            <DropdownMenuTrigger asChild>
                              <SessionMenuTrigger
                                onFocus={(event) => {
                                  groupMenuTriggerRef.current =
                                    event.currentTarget;
                                }}
                                onPointerDown={(event) => {
                                  groupMenuTriggerRef.current =
                                    event.currentTarget;
                                  // Hybrid-pointer iPads with an attached trackpad
                                  // still use the desktop DropdownMenu for pointer
                                  // clicks, but open the Action Sheet when tapped
                                  // by finger.
                                  if (event.pointerType === 'touch') {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    openRowActionSheet(event.currentTarget);
                                  }
                                }}
                                onClick={(event) => {
                                  groupMenuTriggerRef.current =
                                    event.currentTarget;
                                }}
                                aria-label={t('sidebar.moreActions')}
                                title={t('sidebar.moreActions')}
                              />
                            </DropdownMenuTrigger>
                            <SessionMenuContent
                              align="end"
                              className="w-auto min-w-48 max-w-80"
                              style={SESSION_MENU_PORTAL_STYLE}
                              onPointerDownOutside={
                                handleSessionMenuPointerDownOutside
                              }
                              onCloseAutoFocus={handleSessionMenuCloseAutoFocus}
                            >
                              <SessionActionMenuItems
                                actions={
                                  sessionActionItems.has('details')
                                    ? [
                                        ...menuActions,
                                        {
                                          id: 'details',
                                          label: t('sidebar.sessionDetails'),
                                          opensDialog: true,
                                          onSelect: () => {
                                            renameFocusSuppressRef.current = true;
                                            rowMenuAnchor.holdDetails(
                                              session.sessionId,
                                            );
                                            setDetailsDialogTarget({
                                              session,
                                              identity: rowIdentity,
                                              standalone,
                                              workspaceLabel: standalone
                                                ? t('sidebar.noWorkspace')
                                                : undefined,
                                              childSessionCount:
                                                tree?.childCount || undefined,
                                              stack: stackInfo,
                                            });
                                          },
                                        },
                                      ]
                                    : menuActions
                                }
                                onGroup={(anchor) =>
                                  openGroupMenuFromAnchor(anchor, session)
                                }
                                subContentStyle={SESSION_MENU_PORTAL_STYLE}
                              />
                            </SessionMenuContent>
                          </SessionMenu>
                        ) : null}
                      </SessionActionsSlot>
                    )}
                  </>
                }
              />
              <SidebarWorktreeSleepStatus worktree={removedWorktree} />
            </>
          )}
        </SessionRowContainer>,
      );
    },
    [
      buildSessionActions,
      loadTitleHistory,
      sessionDragProps,
      editingRecent,
      selectionMode,
      workspaces,
      canBulkDeleteSession,
      refreshSelectedSession,
      selectedSessions,
      bulkWorking,
      busySessionIds,
      canDeleteSession,
      getSessionPrRefreshAction,
      getSessionPrActions,
      prConsoleOpener,
      isSessionSelectable,
      canRenameSession,
      onError,
      suggestTitle,
      canUnarchiveSession,
      cancelRename,
      completedUnreadIds,
      editingSessionIdentity,
      exportingSessionIds,
      getArchivedExportWorkspaceCwd,
      getIdentityForSession,
      getSessionWorkspaceCwd,
      handleDeleteSession,
      handleExportSession,
      handleLoadSession,
      handleRenameFromMenu,
      handleSessionMenuCloseAutoFocus,
      handleSessionMenuOpenChange,
      handleSessionMenuPointerDownOutside,
      handleUnarchive,
      isCurrentSession,
      connection.error,
      connection.sessionContext?.kind,
      connection.sessionId,
      onSelectCurrentSession,
      openGroupMenuFromAnchor,
      invalidateGroupCatalogRequests,
      rowMenuAnchor,
      currentSessionActive,
      resolveSessionWorkspaceScope,
      saveRename,
      sessionActionItems,
      inlineActionItems,
      isTouchActions,
      mobileOpen,
      useActionSheet,
      isUltraNarrowHost,
      actionSheetTarget?.identity,
      livePresence,
      openRenameDialog,
      startRename,
      effectiveArchivedSort,
      detailed,
      activityNow,
      sessionSort,
      recencySort,
      getParentSessionDetails,
      getSessionStackDetails,
      isPrimaryStackSession,
      sourceScopedSessions,
      secondaryActiveSessions,
      pinnedSessions,
      stacksByIdentity,
      language,
      t,
    ],
  );

  const buildSessionTreeRows = useCallback(
    (
      treeSessions: readonly DaemonSessionSummary[],
      runsAsRoots = false,
      continuationByRun?: ReadonlyMap<string, number>,
    ) =>
      buildSessionTreeSection<{
        renameFormDisabled?: boolean;
        taskLabel?: string;
      }>(
        runsAsRoots
          ? withScheduledTaskRoots(sessionTree, continuationByRun)
          : sessionTree,
        treeSessions,
        (row, tree, extra) => renderSessionRow(row.session, { tree, ...extra }),
      ),
    [renderSessionRow, sessionTree],
  );

  const { body, primaryVisibleSessions } = useMemo(() => {
    // Rename only has to reveal the edited row. Expanding the whole catalog —
    // or even the whole section — mounted hundreds of rows exactly when the
    // rename editor opened, which is what made typing lag. The index test below
    // is measured in root space, matching every caller's slice budget: one
    // top-level root per slot, its expanded children riding along.
    const isEditingRow =
      !pinnedSectionHostsEditing &&
      !editingRecent &&
      editingSessionIdentity !== null
        ? (session: DaemonSessionSummary) =>
            getIdentityForSession(session) === editingSessionIdentity
        : undefined;
    const withLoadMore = workingFold.withLoadMore(buildSessionTreeRows);
    const renderFlatSessions = () => {
      const treeRows = sessionTree.buildRows(workingFold.filteredActive);
      const { rootCount, visibleCount, previewLimited, displayedRows } =
        resolveSessionTreePreview({
          rows: treeRows,
          baseRootLimit: projectSessionVisibleCount,
          activeSessionId: primaryActiveSessionId,
          focusedSessionId: sessionTree.focusedSessionId ?? undefined,
          menuAnchorSessionId: sessionTree.menuAnchorSessionId ?? undefined,
          canLimit: true,
          isEditingSession: isEditingRow,
        });
      const visible = displayedRows.map((row) => row.session);
      return {
        primaryVisibleSessions: visible,
        body: withLoadMore(
          renderSessionTreeRows(sessionTree, displayedRows, (row, tree) =>
            renderSessionRow(row.session, { tree }),
          ),
          { previewLimited, rootCount, visibleCount },
          'filtered',
          visible,
        ),
      };
    };
    // Gate notices on the resource, not the filtered view: background
    // refreshes set loading/error while retaining the settled page, so a
    // filter-empty or empty-but-settled view must not flash or swap to retry.
    if (
      !rows.length &&
      priority.shouldShowWorkspaceSessionsSkeleton({
        hasPage: sessionsPage !== undefined,
        error: Boolean(error),
        loading,
        liveStateEnabled: primaryWorkspaceSessionLiveStateEnabled,
        liveStateAvailable: daemonAvailable,
        catalogRequestsEnabled: sessionCatalogRequestsEnabled,
      })
    ) {
      return {
        body: <WorkspaceSessionsSkeleton />,
        primaryVisibleSessions: [],
      };
    }
    if (error && sessionsPage === undefined && !rows.length) {
      return {
        primaryVisibleSessions: [],
        body: (
          <button
            className={styles.retry}
            type="button"
            onClick={() => void reload({ interactive: true })}
          >
            {t('sidebar.loadFailed')}
          </button>
        ),
      };
    }
    if (
      filteredSessions.length === 0 &&
      (selectedSessionSource === 'channel' ||
        channelSessionSections !== null ||
        !organizationEnabled ||
        sessionSections.length === 0)
    ) {
      return {
        primaryVisibleSessions: [],
        body: pending ? null : primaryPagedSessions.hasMore ? (
          withLoadMore()
        ) : (
          <div className={styles.notice}>{t('sidebar.noSessions')}</div>
        ),
      };
    }
    const resolveSectionPreview = (
      section: Pick<SessionSection, 'id' | 'sessions' | 'hideHeader'>,
      visible: DaemonSessionSummary[],
      kind: SessionSection['kind'] = 'recent',
    ) => {
      const waiting =
        kind === 'color' || kind === 'group'
          ? groupedScheduledTaskWaiting(section.sessions, t)
          : undefined;
      const tree = buildSessionTreeRows(
        section.sessions,
        kind !== 'recent',
        waiting?.continuationByRun,
      );
      const expanded =
        section.hideHeader ||
        isSessionSectionExpanded(collapsedSessionSectionIds, section.id) ||
        (isEditingRow !== undefined && section.sessions.some(isEditingRow));
      const preview = resolveSessionTreePreview({
        rows: tree.rows,
        baseRootLimit:
          primaryGroupVisibleCounts.get(section.id) ??
          SIDEBAR_SESSION_PREVIEW_LIMIT,
        activeSessionId: primaryActiveSessionId,
        focusedSessionId: sessionTree.focusedSessionId ?? undefined,
        menuAnchorSessionId: sessionTree.menuAnchorSessionId ?? undefined,
        canLimit: true,
        isEditingSession: isEditingRow,
      });
      if (expanded) {
        for (const row of preview.displayedRows) visible.push(row.session);
      }
      return {
        tree,
        expanded,
        waitingHint: waiting?.hint,
        limitSection: !preview.editingBeyondBound,
        visibleCount: preview.visibleCount,
      };
    };
    if (channelSessionSections) {
      const visible: DaemonSessionSummary[] = [];
      const nodes = channelSessionSections.map((section) => {
        const { tree, expanded, limitSection, visibleCount } =
          resolveSectionPreview(section, visible);
        return (
          <SessionGroupSection
            key={section.id}
            id={section.id}
            label={section.label}
            count={tree.rootCount}
            itemCount={tree.rootCount}
            renderChildren={(limit) => tree.renderNodes(limit)}
            limitSessions={limitSection}
            visibleCount={visibleCount}
            onVisibleCountChange={(next) =>
              setPrimaryGroupVisibleCount(section.id, next)
            }
            expanded={expanded}
            onToggle={() => toggleSessionSection(section.id)}
          />
        );
      });
      return {
        body: withLoadMore(nodes, undefined, 'filtered', visible),
        primaryVisibleSessions: visible,
      };
    }
    if (selectedSessionSource === 'channel') {
      return renderFlatSessions();
    }
    if (sessionSections.length === 0) {
      return renderFlatSessions();
    }

    const visible: DaemonSessionSummary[] = [];
    const nodes = sessionSections.map((section) => {
      const group = section.group;
      const isScheduledTask = section.kind === 'scheduled-task';
      const { tree, expanded, waitingHint, limitSection, visibleCount } =
        resolveSectionPreview(section, visible, section.kind);
      return (
        <SessionGroupSection
          key={section.id}
          id={section.id}
          label={section.label}
          count={tree.rootCount}
          itemCount={tree.rootCount}
          renderChildren={(limit) =>
            tree.renderNodes(limit, (row) => ({
              taskLabel: isScheduledTask ? section.label : undefined,
              renameFormDisabled:
                Boolean(row.session.isPinned) &&
                pinnedExpanded &&
                pinnedSessions.some(
                  (candidate) =>
                    getIdentityForSession(candidate) ===
                    getIdentityForSession(row.session),
                ),
            }))
          }
          color={section.color}
          {...(isScheduledTask
            ? scheduledTaskGroupHeader(section.sessions)
            : { hint: waitingHint })}
          hideHeader={section.hideHeader}
          limitSessions={limitSection}
          visibleCount={visibleCount}
          onVisibleCountChange={(next) =>
            setPrimaryGroupVisibleCount(section.id, next)
          }
          expanded={expanded}
          onToggle={() => toggleSessionSection(section.id)}
          onRename={
            section.kind === 'group' && group && canOrganizeWorkspace()
              ? () => handleRenameGroup(group)
              : undefined
          }
          onDelete={
            section.kind === 'group' && group && canOrganizeWorkspace()
              ? () => handleDeleteGroup(group)
              : undefined
          }
          renameLabel={t('sidebar.groupRename')}
          deleteLabel={t('sidebar.groupDelete')}
          actionsDisabled={groupBusy}
          isTouchActions={isTouchActions}
          onMenuOpenChange={handleSessionMenuOpenChange}
        />
      );
    });
    return {
      body: withLoadMore(nodes, undefined, 'scoped', visible),
      primaryVisibleSessions: visible,
    };
  }, [
    collapsedSessionSectionIds,
    canOrganizeWorkspace,
    channelSessionSections,
    daemonAvailable,
    editingRecent,
    editingSessionIdentity,
    error,
    filteredSessions.length,
    getIdentityForSession,
    groupBusy,
    handleDeleteGroup,
    handleRenameGroup,
    handleSessionMenuOpenChange,
    isTouchActions,
    loading,
    organizationEnabled,
    pinnedExpanded,
    pinnedSectionHostsEditing,
    primaryWorkspaceSessionLiveStateEnabled,
    sessionCatalogRequestsEnabled,
    pinnedSessions,
    primaryActiveSessionId,
    primaryGroupVisibleCounts,
    primaryPagedSessions.hasMore,
    pending,
    rows.length,
    buildSessionTreeRows,
    reload,
    renderSessionRow,
    sessionTree,
    selectedSessionSource,
    sessionSections,
    sessionsPage,
    projectSessionVisibleCount,
    setPrimaryGroupVisibleCount,
    t,
    toggleSessionSection,
    workingFold,
  ]);

  const standaloneSessionsSupported = Boolean(
    workspace.capabilities?.features?.includes(
      STANDALONE_SESSIONS_CAPABILITY,
    ) === true &&
      !lockedWorkspaceCwd &&
      onLoadStandaloneSession &&
      onStandaloneNotice,
  );
  const standaloneSessionsVisible = Boolean(
    !sectionView &&
      (workspaceFilter === 'all' || workspaceFilter === 'standalone') &&
      standaloneSessionsSupported,
  );
  const archivedStandaloneSessionsVisible =
    standaloneSessionsSupported &&
    showLocalArchived &&
    archiveSourceType !== 'channel';
  const handleStandaloneMutation = useCallback(() => {
    setStandaloneRefreshKey((value) => value + 1);
  }, []);
  const visits = useSessionVisits(workspace.client, connection, {
    active: daemonAvailable && currentSessionActive && !sessionTransitioning,
    workspaces: sidebarWorkspaces,
    primaryWorkspaceCwd,
    includeStandalone: standaloneSessionsSupported && !sectionView,
  });
  const renderRecent = (
    adapter?: (session: DaemonSessionSummary) => StandaloneSessionRowAdapter,
  ) =>
    !activityDateMode &&
    canShowRecent && (
      <RecentSessions
        view={sessionView}
        visits={visits}
        workspaceListRef={workspaceListRef}
        sortBy={recencySort}
        groupByParent={groupByParent}
        client={workspace.client}
        onStandaloneSessionsChange={standaloneAttention.onRecent}
        onNewSession={() => handleNewSession()}
        newSessionDisabled={newSessionDisabled}
        refreshPaused={sessionTransitioning}
        workspaces={projectWorkspaces}
        includeStandalone={Boolean(adapter)}
        sourceMetadataEnabled={sourceMetadataEnabled}
        organizationEnabled={organizationEnabled}
        batchCatalogEnabled={sessionCatalogBatchSupported}
        liveStateEnabled={workspaceSessionLiveStateEnabled}
        liveStateWorkspaceCwds={liveStateWorkspaceCwds}
        currentSessionId={connection.sessionId}
        refreshKey={
          standaloneSessionsReloadToken + workspaceSessionsReloadToken
        }
        standaloneMutationKey={standaloneRefreshKey}
        liveStateChangeToken={catalogChangeToken}
        consumeLiveStateDirtyWorkspaces={consumeLiveStateDirtyWorkspaces}
        selectionMode={selectionMode}
        {...workingFold.recentProps}
        renderSession={(entry, ambiguousId) => {
          if (entry.workspaceCwd === undefined) {
            return adapter
              ? renderSessionRow(entry.session, {
                  standalone: adapter(entry.session),
                  recent: true,
                })
              : null;
          }
          if (!entry.workspaceCwd || entry.session.sourceType === 'standalone')
            return null;
          const session = applyOptimisticPin({
            ...entry.session,
            workspaceCwd: entry.workspaceCwd,
          });
          if (
            session.isPinned ||
            pinnedSectionIdentities.has(getIdentityForSession(session))
          )
            return null;
          return renderSessionRow(session, { recent: true, ambiguousId });
        }}
      />
    );
  const handleStandaloneArchivedStatus = useCallback(
    (status: {
      count: number;
      matchedCount?: number;
      hasMore?: boolean;
      loading: boolean;
      error: boolean;
    }) => {
      setStandaloneArchivedStatus(status);
      if (!status.loading && !status.error) {
        setKnownStandaloneArchivedCount(status.count);
      }
    },
    [],
  );
  const handleLoadMoreArchivedWorkspace = useCallback(
    async (cwd: string) => {
      const existing = archivedExtraPagesRef.current[cwd];
      if (existing?.loading) return;
      const baseCursor =
        cwd === primaryGroupCwd
          ? archivedNextCursor
          : secondaryArchivedCursorByCwd.get(cwd);
      const cursor = existing ? existing.nextCursor : baseCursor;
      if (!cursor) return;
      const generation = archivedPaginationGenerationRef.current;
      setArchivedExtraPagesByCwd((current) => ({
        ...current,
        [cwd]: {
          sessions: current[cwd]?.sessions ?? [],
          nextCursor: cursor,
          loading: true,
        },
      }));
      const pageOptions = {
        pageSize: SESSION_LIST_PAGE_SIZE,
        cursor,
        archiveState: 'archived' as const,
        ...(archivedServerSortBy ? { sortBy: archivedServerSortBy } : {}),
        ...(archiveSourceType ? { sourceType: archiveSourceType } : {}),
      };
      try {
        const useQualifiedRoute =
          cwd !== primaryGroupCwd ||
          archivedCatalogQuery?.routeKind === 'qualified';
        const page = await (useQualifiedRoute
          ? workspace.client
              .workspaceByCwd(cwd)
              .listWorkspaceSessionsPage(pageOptions)
          : workspace.client.listWorkspaceSessionsPage(cwd, pageOptions));
        if (archivedPaginationGenerationRef.current !== generation) return;
        setArchivedExtraPagesByCwd((current) => ({
          ...current,
          [cwd]: {
            sessions: mergeWorkspacePageSessions(
              workspace.client,
              current[cwd]?.sessions,
              page.sessions,
              cwd,
              getIdentityForSession,
            ),
            nextCursor: page.nextCursor,
            loading: false,
          },
        }));
      } catch (err) {
        if (archivedPaginationGenerationRef.current !== generation) return;
        setArchivedExtraPagesByCwd((current) => ({
          ...current,
          [cwd]: {
            sessions: current[cwd]?.sessions ?? [],
            nextCursor: cursor,
            loading: false,
            error: err instanceof Error ? err.message : t('sidebar.loadFailed'),
          },
        }));
      }
    },
    [
      archiveSourceType,
      archivedCatalogQuery?.routeKind,
      archivedNextCursor,
      archivedServerSortBy,
      getIdentityForSession,
      primaryGroupCwd,
      secondaryArchivedCursorByCwd,
      t,
      workspace.client,
    ],
  );
  const formatArchivedGroupCount = useCallback(
    (count: number, hasMore: boolean) =>
      hasMore
        ? t('sidebar.archivedCountMore', { count })
        : t('sidebar.archivedCount', { count }),
    [t],
  );
  const unfilteredArchivedWorkspaceGroups = useMemo<
    ArchivedWorkspaceGroup[]
  >(() => {
    const byCwd = new Map<string, DaemonSessionSummary[]>();
    for (const session of allArchivedSessions) {
      const cwd = getSessionWorkspaceCwd(session);
      const current = byCwd.get(cwd) ?? [];
      current.push(session);
      byCwd.set(cwd, current);
    }
    const ordered: Array<{
      cwd: string;
      label: string;
      sessions: DaemonSessionSummary[];
    }> = [];
    const visited = new Set<string>();
    for (const entry of orderedArchivedProjectWorkspaces) {
      const sessionsForWorkspace = byCwd.get(entry.cwd);
      if (!sessionsForWorkspace) continue;
      visited.add(entry.cwd);
      ordered.push({
        cwd: entry.cwd,
        label: workspaceLabelForCwd(entry.cwd, archivedProjectWorkspaces),
        sessions: sessionsForWorkspace,
      });
    }
    const unregistered: Array<{
      cwd: string;
      label: string;
      sessions: DaemonSessionSummary[];
    }> = [];
    for (const [cwd, groupSessions] of byCwd) {
      if (visited.has(cwd)) continue;
      unregistered.push({
        cwd,
        label: cwd
          ? workspaceLabelForCwd(cwd, archivedProjectWorkspaces)
          : t('sidebar.projectFallback'),
        sessions: groupSessions,
      });
    }
    unregistered.sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
    );
    return [...ordered, ...unregistered].map((group) => {
      const extra = archivedExtraPagesByCwd[group.cwd];
      const baseCursor =
        group.cwd === primaryGroupCwd
          ? archivedNextCursor
          : secondaryArchivedCursorByCwd.get(group.cwd);
      return {
        ...group,
        hasMore: Boolean(extra ? extra.nextCursor : baseCursor),
        loadingMore: Boolean(extra?.loading),
        loadMoreError: extra?.error,
      };
    });
  }, [
    allArchivedSessions,
    archivedExtraPagesByCwd,
    archivedNextCursor,
    archivedProjectWorkspaces,
    getSessionWorkspaceCwd,
    orderedArchivedProjectWorkspaces,
    primaryGroupCwd,
    secondaryArchivedCursorByCwd,
    t,
  ]);
  const filteredArchivedWorkspaceGroups = useMemo<
    ArchivedWorkspaceGroup[]
  >(() => {
    if (!showLocalArchived || archivedWorkspaceFilter === '__standalone__') {
      return [];
    }
    const needsClientSort =
      (effectiveArchivedSort === 'createdAt' && !createdAtSortSupported) ||
      (effectiveArchivedSort === 'alphabetical' && !archivedAtSortSupported);
    const groups: ArchivedWorkspaceGroup[] = [];
    for (const group of unfilteredArchivedWorkspaceGroups) {
      if (
        archivedWorkspaceFilter !== 'all' &&
        group.cwd !== archivedWorkspaceFilter
      ) {
        continue;
      }
      const matched = group.sessions.filter((session) =>
        matchesArchivedSearch(session, archivedSearchQuery),
      );
      if (matched.length === 0 && !group.hasMore) continue;
      const orderedSessions = needsClientSort
        ? [...matched].sort((a, b) =>
            compareArchivedSessions(a, b, effectiveArchivedSort),
          )
        : matched;
      groups.push({ ...group, sessions: orderedSessions });
    }
    return groups;
  }, [
    archivedAtSortSupported,
    archivedSearchQuery,
    archivedWorkspaceFilter,
    createdAtSortSupported,
    effectiveArchivedSort,
    showLocalArchived,
    unfilteredArchivedWorkspaceGroups,
  ]);
  const archivedTypeOptions = useMemo<ArchivedTypeOption[]>(
    () => [
      { value: 'all', label: t('sidebar.archiveTypeAll') },
      ...(hasArchivedSourceOptions
        ? [
            {
              value: 'tasks' as const,
              label: t('sidebar.sessionSource.tasks'),
            },
            {
              value: 'channels' as const,
              label: t('sidebar.sessionSource.channels'),
            },
          ]
        : []),
      ...(hasArchivedOriginOptions
        ? [
            { value: 'local' as const, label: t('sidebar.archiveTypeLocal') },
            { value: 'cloud' as const, label: t('sidebar.archiveTypeCloud') },
          ]
        : []),
    ],
    [hasArchivedOriginOptions, hasArchivedSourceOptions, t],
  );
  const archivedSortOptions = useMemo<ArchivedSortOption[]>(
    () => [
      ...(archivedAtSortSupported
        ? [{ value: 'archivedAt' as const, label: t('sidebar.sortArchived') }]
        : []),
      { value: 'updatedAt', label: t('sidebar.sortUpdated') },
      ...(questionSortSupported
        ? [
            {
              value: 'lastUserPromptAt' as const,
              label: t('sidebar.sortQuestion'),
            },
          ]
        : []),
      { value: 'createdAt', label: t('sidebar.sortCreated') },
      { value: 'alphabetical', label: t('sidebar.sortAlphabetical') },
    ],
    [archivedAtSortSupported, questionSortSupported, t],
  );
  const archivedWorkspaceOptions = useMemo<ArchivedWorkspaceOption[]>(() => {
    const options: ArchivedWorkspaceOption[] = [];
    if (
      archivedStandaloneSessionsVisible &&
      (knownStandaloneArchivedCount > 0 ||
        archivedWorkspaceFilter === '__standalone__')
    ) {
      options.push({
        value: '__standalone__',
        label: t('sidebar.noWorkspaceSessions'),
        count: knownStandaloneArchivedCount,
      });
    }
    const seen = new Set<string>();
    for (const group of unfilteredArchivedWorkspaceGroups) {
      seen.add(group.cwd);
      options.push({
        value: group.cwd,
        label: group.label,
        count: group.sessions.length,
      });
    }
    if (
      archivedWorkspaceFilter !== 'all' &&
      archivedWorkspaceFilter !== '__standalone__' &&
      !isManagedWorkspaceFilter(archivedWorkspaceFilter) &&
      !seen.has(archivedWorkspaceFilter)
    ) {
      options.push({
        value: archivedWorkspaceFilter,
        label: archivedWorkspaceFilter
          ? workspaceLabelForCwd(
              archivedWorkspaceFilter,
              archivedProjectWorkspaces,
            )
          : t('sidebar.projectFallback'),
        count: 0,
      });
    }
    return appendManagedArchivedWorkspaceOptions(
      options,
      showCloudArchived ? managedArchivedSessions?.workspaces : undefined,
      archivedWorkspaceFilter,
    );
  }, [
    archivedProjectWorkspaces,
    archivedStandaloneSessionsVisible,
    archivedWorkspaceFilter,
    knownStandaloneArchivedCount,
    managedArchivedSessions?.workspaces,
    showCloudArchived,
    t,
    unfilteredArchivedWorkspaceGroups,
  ]);
  const showArchivedWorkspaceFilter =
    !lockedWorkspaceCwd &&
    (showLocalArchived ||
      Boolean(managedArchivedSessions?.workspaces?.length)) &&
    (archivedWorkspaceFilter !== 'all' || archivedWorkspaceOptions.length > 1);

  const archivedSection = useMemo(() => {
    if (
      (!sessionArchiveEnabled &&
        !standaloneSessionsSupported &&
        managedArchivedSessions === undefined) ||
      !archivedSessionsTarget
    ) {
      return null;
    }

    const showStandaloneInArchived =
      archivedStandaloneSessionsVisible &&
      (archivedWorkspaceFilter === 'all' ||
        archivedWorkspaceFilter === '__standalone__') &&
      Boolean(onLoadStandaloneSession && onStandaloneNotice);
    const standaloneMatchedCount = showStandaloneInArchived
      ? (standaloneArchivedStatus.matchedCount ??
        standaloneArchivedStatus.count)
      : 0;
    const filteredWorkspaceSessionCount =
      filteredArchivedWorkspaceGroups.reduce(
        (sum, group) => sum + group.sessions.length,
        0,
      );
    const cloudCount = showCloudArchived
      ? (managedArchivedSessions?.matchedCount ??
        managedArchivedSessions?.count ??
        0)
      : 0;
    const archivedCount =
      filteredWorkspaceSessionCount + standaloneMatchedCount + cloudCount;
    const archivedLoadingWithStandalone =
      effectiveArchivedLoading ||
      (showStandaloneInArchived && standaloneArchivedStatus.loading) ||
      (showCloudArchived && Boolean(managedArchivedSessions?.loading));
    const archivedErrorWithStandalone =
      effectiveArchivedError ||
      (showStandaloneInArchived && standaloneArchivedStatus.error);
    const hasMoreArchivedSessions =
      filteredArchivedWorkspaceGroups.some((group) => group.hasMore) ||
      (showStandaloneInArchived && Boolean(standaloneArchivedStatus.hasMore));
    const showPaginationSortHint =
      ((effectiveArchivedSort === 'createdAt' && !createdAtSortSupported) ||
        (effectiveArchivedSort === 'alphabetical' &&
          !archivedAtSortSupported)) &&
      hasMoreArchivedSessions;

    let emptyState: ArchivedEmptyState = 'none';
    if (
      !archivedLoadingWithStandalone &&
      archivedCount === 0 &&
      (archivedErrorWithStandalone || !hasMoreArchivedSessions) &&
      !(showCloudArchived && managedArchivedSessions?.error)
    ) {
      if (archivedErrorWithStandalone) {
        emptyState = 'retry';
      } else if (archivedSearchQuery.trim().length > 0) {
        emptyState = 'filtered';
      } else if (archivedWorkspaceFilter !== 'all') {
        emptyState = 'workspace';
      } else {
        emptyState = 'empty';
      }
    }

    const handleArchivedRetry = () => {
      archivedPaginationGenerationRef.current += 1;
      setArchivedExtraPagesByCwd({});
      if (archivedIncludePrimaryWorkspaceSessions && showLocalArchived) {
        void reloadArchived({ interactive: true }).catch(() => undefined);
      }
      if (showLocalArchived) {
        setStandaloneRefreshKey((value) => value + 1);
        for (const workspaceCwd of archivedSecondaryWorkspaceCwds) {
          sessionCatalogController.refreshWorkspace(workspaceCwd);
        }
      }
    };

    const standaloneContent =
      showStandaloneInArchived &&
      handleLoadStandaloneSession &&
      onStandaloneNotice ? (
        <StandaloneRecents
          sortBy={archivedServerSortBy}
          clientSort={effectiveArchivedSort}
          archiveState="archived"
          currentSessionId={connection.sessionId}
          currentSessionReady={
            connection.status === 'connected' &&
            !connection.error &&
            !connection.loadingTranscript &&
            !connection.catchingUp
          }
          refreshKey={standaloneRefreshKey + standaloneSessionsReloadToken}
          searchQuery={archivedSearchQuery}
          hideWhenSearchEmpty
          groupCountLabel={formatArchivedGroupCount}
          renderSession={(session, standalone) =>
            renderSessionRow(session, {
              isArchived: standalone.isArchived,
              standalone,
            })
          }
          onLoadSession={handleLoadStandaloneSession}
          onRenameSession={(sessionId, displayName) =>
            onSessionRenameConfirmed?.(undefined, sessionId, displayName)
          }
          onMutated={handleStandaloneMutation}
          onStatusChange={handleStandaloneArchivedStatus}
          onError={onError}
          onNotice={onStandaloneNotice}
        />
      ) : null;

    return createPortal(
      <div className={styles.archivedList}>
        <ArchivedSessionsPanel
          searchQuery={archivedSearchQuery}
          onSearchQueryChange={setArchivedSearchQuery}
          typeFilter={effectiveArchiveType}
          onTypeFilterChange={setArchiveType}
          typeOptions={archivedTypeOptions}
          sortBy={effectiveArchivedSort}
          onSortByChange={changeArchivedSort}
          sortOptions={archivedSortOptions}
          workspaceFilter={archivedWorkspaceFilter}
          onWorkspaceFilterChange={setArchivedWorkspaceFilter}
          workspaceOptions={archivedWorkspaceOptions}
          showWorkspaceFilter={showArchivedWorkspaceFilter}
          workspaceGroups={filteredArchivedWorkspaceGroups}
          renderSession={(session) =>
            renderSessionRow(session, { isArchived: true })
          }
          onLoadMoreWorkspace={(cwd) =>
            void handleLoadMoreArchivedWorkspace(cwd)
          }
          managedContent={
            showCloudArchived ? managedArchivedSessions?.content : undefined
          }
          standaloneContent={standaloneContent}
          showPaginationSortHint={showPaginationSortHint}
          emptyState={emptyState}
          showFooterRetry={archivedCount > 0 && archivedErrorWithStandalone}
          onRetry={handleArchivedRetry}
          onClearFilters={() => {
            setArchivedSearchQuery('');
            setArchiveType('all');
            setArchivedWorkspaceFilter('all');
          }}
          onShowAllWorkspaces={() => setArchivedWorkspaceFilter('all')}
          formatGroupCount={formatArchivedGroupCount}
        />
      </div>,
      archivedSessionsTarget,
    );
  }, [
    archivedAtSortSupported,
    archivedIncludePrimaryWorkspaceSessions,
    archivedSearchQuery,
    archivedSecondaryWorkspaceCwds,
    archivedServerSortBy,
    archivedSessionsTarget,
    archivedSortOptions,
    archivedStandaloneSessionsVisible,
    archivedTypeOptions,
    archivedWorkspaceFilter,
    archivedWorkspaceOptions,
    changeArchivedSort,
    connection.catchingUp,
    connection.error,
    connection.loadingTranscript,
    connection.sessionId,
    connection.status,
    createdAtSortSupported,
    effectiveArchiveType,
    effectiveArchivedError,
    effectiveArchivedLoading,
    effectiveArchivedSort,
    filteredArchivedWorkspaceGroups,
    formatArchivedGroupCount,
    handleLoadMoreArchivedWorkspace,
    handleStandaloneArchivedStatus,
    handleStandaloneMutation,
    managedArchivedSessions,
    onError,
    handleLoadStandaloneSession,
    onLoadStandaloneSession,
    onSessionRenameConfirmed,
    onStandaloneNotice,
    reloadArchived,
    renderSessionRow,
    sessionArchiveEnabled,
    sessionCatalogController,
    showArchivedWorkspaceFilter,
    showCloudArchived,
    showLocalArchived,
    standaloneArchivedStatus,
    standaloneRefreshKey,
    standaloneSessionsReloadToken,
    standaloneSessionsSupported,
  ]);
  const displayMenuEnabled =
    managedWorkspaces === undefined ||
    activityDateGroupingSupported ||
    sessionSortSupported ||
    standaloneSessionsVisible ||
    sidebarWorkspaces.length + (managedOptions?.length ?? 0) > 1 ||
    workspaceFilter !== 'all';
  const sessionActionControlsVisible =
    !hideSessionActionControls &&
    !sectionView &&
    sessionContent === undefined &&
    (railLayout || !collapsed || mobileOpen);
  const sessionActionButtonClassName =
    'size-8 shrink-0 cursor-pointer rounded-lg p-[7px] hover:bg-accent';
  const footerOptions =
    footer && typeof footer === 'object' ? footer : undefined;
  const customSettingsHandler = footerOptions?.onOpenSettings;
  const searchEnabled = !liveView && !hideProjectHeader;
  const resolvedCommandPalette = useSidebarPalette(
    commandPalette,
    searchEnabled,
    searchOpen,
    setSearchOpen,
    searchTriggerRef,
    onSearchQueryChange,
    {
      onNewSession,
      overloadPaused,
      onSelectWorkspace: onSelectWorkspace
        ? (workspaceCwd) =>
            runNavigationWithGuard(() => onSelectWorkspace(workspaceCwd))
        : undefined,
      selectedWorkspaceCwd: workflowWorkspaceCwd,
      onOpenSettings: customSettingsHandler ?? onOpenSettings,
      onOpenPlugins,
      onOpenScheduledTasks,
      onOpenEventInbox,
      onOpenSessions: gate(canOpenSessionsOverview !== false, onOpenSessions),
      onOpenWorkspacesOverview,
      onOpenPrWatches,
      onOpenGoals,
      onOpenWorkflows: gate(workflowsEnabled, onOpenWorkflows),
      onOpenArtifacts,
      onOpenDaemonStatus,
      paletteNav: navInfo(projectFeaturesEnabled, primaryNavItems, footerItems),
    },
  );
  const {
    setManagedSearchSlot,
    setManagedHomeNode,
    setManagedHostNode,
    registerWorkspace,
  } = useManagedSidebarHostSync({
    searchOpen,
    onDismissSearch: () => {
      setSearchOpen(false);
      onSearchQueryChange?.('');
    },
    filters: {
      onWorkspaceRemoved: (id) => {
        if (managedWorkspaceIdFromFilter(workspaceFilter) === id)
          changeWorkspaceFilter('all');
        if (managedWorkspaceIdFromFilter(archivedWorkspaceFilter) === id)
          setArchivedWorkspaceFilter('all');
      },
      mixed: managedSidebarMixed(sidebarWorkspaces, managedSidebarSnapshot),
      workspaceFilter,
      archivedSearchQuery,
      archivedWorkspaceFilter,
      useActionSheet,
      ...(dualSource
        ? {
            workspaceReorder: {
              canReorder: allowManaged,
              getDropTargetProps: (id) =>
                workspaceDrag.getDropTargetProps(managedWorkspaceOrderKey(id)),
              dragging: workspaceDrag.isDragging,
              orderKeys: reorderKeys,
              onDragStart: (workspaceId, event) =>
                workspaceDrag.startDrag(
                  managedWorkspaceOrderKey(workspaceId),
                  event,
                ),
              onDragEnd: workspaceDrag.endDrag,
              getMoveActions: (workspaceId) => {
                const key = managedWorkspaceOrderKey(workspaceId);
                return workspaceMoveActions(
                  key,
                  allowManaged,
                  reorderRanks.get(key) ?? -1,
                  reorderKeys.length,
                  moveWorkspaceInList,
                );
              },
            },
          }
        : {}),
    },
    onManagedHostFiltersChange,
  });
  const renderWorkspaceRows = (
    renderLocal: (
      ws: (typeof projectWorkspaces)[number],
      rowKey: string,
      dropPosition: 'before' | 'after' | null,
    ) => ReactNode,
  ) =>
    activityDateMode || recentOnly
      ? null
      : workspaceView.visible.map((row) => {
          if ('cwd' in row) {
            const rowKey = dualSource
              ? localWorkspaceOrderKey(row.cwd)
              : row.cwd;
            return renderLocal(
              row,
              rowKey,
              workspaceDrag.getDropPosition(rowKey),
            );
          }
          const managedKey = managedWorkspaceOrderKey(row.workspaceId);
          const dropPosition = workspaceDrag.getDropPosition(managedKey);
          return (
            <ManagedWorkspaceSlot
              key={managedKey}
              id={row.workspaceId}
              register={registerWorkspace}
              className={cx(
                dropPosition === 'after' && styles.workspaceDropAfter,
                dropPosition === 'before' && styles.workspaceDropBefore,
              )}
            />
          );
        });
  const managedHostBlock = showManagedHost && (
    <ManagedWorkspaceHost
      homeRef={setManagedHomeNode}
      hostRef={setManagedHostNode}
      hidden={shouldHideManagedWorkspaces(workspaceFilter)}
    >
      {managedWorkspaces}
    </ManagedWorkspaceHost>
  );
  // The activity panel replaces the session list, so a query typed there
  // filters rows the panel never shows.
  const topRowSearchVisible =
    searchEnabled && !activityOpen && (railLayout || !collapsed || mobileOpen);
  // The top row owns the search control whenever it is visible. Hosts that
  // hide the brand row, and the collapsed strip (whose session list lives in
  // a popover), fall back to the older Projects-header placement.
  const searchInProjectHeader =
    !shouldRenderBrand || (!railLayout && collapsed && !mobileOpen);
  const renderSearchToggle = (className: string) => (
    <button
      type="button"
      className={className}
      title={t('sidebar.search')}
      aria-label={t('sidebar.search')}
      aria-expanded={searchOpen}
      aria-haspopup="dialog"
      onClick={(event) => {
        searchTriggerRef.current = event.currentTarget;
        setSearchOpen(true);
      }}
    >
      <SearchIcon size={18} strokeWidth={1.5} />
    </button>
  );
  const primaryNavEntries: SidebarNavEntry[] = [];
  if (phoneNav && showOverview) {
    primaryNavEntries.push({
      key: 'sessions',
      label: t('sidebar.sessionsOverview'),
      active: activePage === 'sessions',
      icon: <PanelsTopLeftIcon size={16} />,
      onClick: () => openNavigation(onOpenSessions),
    });
  }
  if (eventInboxNavigationEnabled) {
    primaryNavEntries.push(
      buildEventInboxNavEntry({
        t,
        active: activePage === 'event-inbox',
        attentionCount: eventInboxAttentionCount,
        onClick: () => openNavigation(onOpenEventInbox),
      }),
    );
  }
  if (projectFeaturesEnabled && onOpenAgents && primaryNavItems.has('agents')) {
    primaryNavEntries.push({
      key: 'agents',
      label: t('agents.title'),
      active: false,
      icon: <BotIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(() => onOpenAgents('agents')),
    });
  }
  if (projectFeaturesEnabled && primaryNavItems.has('plugins')) {
    primaryNavEntries.push({
      key: 'plugins',
      label: t('sidebar.plugins'),
      active: activePage === 'plugins',
      icon: <BlocksIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(onOpenPlugins),
    });
  }
  if (projectFeaturesEnabled && primaryNavItems.has('channels')) {
    primaryNavEntries.push({
      key: 'channels',
      label: t('sidebar.channels'),
      active: activePage === 'channels',
      icon: <MessagesSquareIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(onOpenChannels, channelNavigationEnabled),
    });
  }
  if (channelEventsNavigationEnabled && onOpenChannelEvents) {
    primaryNavEntries.push({
      key: 'channel-events',
      label: t('sidebar.channelEvents'),
      active: activePage === 'channel-events',
      icon: <ActivityIcon size={16} strokeWidth={1.2} />,
      onClick: () =>
        openNavigation(onOpenChannelEvents, channelEventsNavigationEnabled),
    });
  }
  if (liveNavigationEnabled && onOpenLive) {
    primaryNavEntries.push({
      key: 'live',
      label: t('sidebar.live'),
      active: activePage === 'live',
      icon: <AudioLinesIcon size={17} strokeWidth={1.8} />,
      onClick: () => openNavigation(onOpenLive, true),
    });
  }
  if (projectFeaturesEnabled && primaryNavItems.has('scheduledTasks')) {
    primaryNavEntries.push({
      key: 'scheduledTasks',
      label: t('sidebar.scheduledTasks'),
      active: activePage === 'scheduledTasks',
      icon: <CalendarClockIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(onOpenScheduledTasks),
    });
  }
  if (
    projectFeaturesEnabled &&
    primaryNavItems.has('prWatches') &&
    onOpenPrWatches
  ) {
    const needsHuman = prWatchSummary?.needsHumanCount ?? 0;
    const active = prWatchSummary?.activeCount ?? 0;
    const hasAttention = needsHuman > 0;
    const hasActive = !hasAttention && active > 0;
    const prWatchesLabel = hasAttention
      ? t('sidebar.prWatchesNeedsHuman', { count: needsHuman })
      : hasActive
        ? t('sidebar.prWatchesActive', { count: active })
        : t('sidebar.prWatches');
    primaryNavEntries.push({
      key: 'prWatches',
      label: prWatchesLabel,
      displayLabel: phoneNav ? t('sidebar.prWatches') : undefined,
      active: activePage === 'prWatches',
      icon: <GitPullRequestIcon size={16} strokeWidth={1.2} />,
      iconOverlay:
        hasAttention || hasActive ? (
          <span
            className={cx(
              styles.prWatchesNavDot,
              hasAttention
                ? styles.prWatchesNavDotAttention
                : styles.prWatchesNavDotActive,
            )}
            data-pr-watches-attention={hasAttention ? '' : undefined}
            data-pr-watches-active={hasActive ? '' : undefined}
            aria-hidden="true"
          />
        ) : undefined,
      trailingBadge:
        hasAttention || hasActive ? (
          <span
            className={cx(
              styles.prWatchesNavBadge,
              hasAttention
                ? styles.prWatchesNavBadgeAttention
                : styles.prWatchesNavBadgeActive,
            )}
            data-pr-watches-attention={hasAttention ? '' : undefined}
            data-pr-watches-active={hasActive ? '' : undefined}
            aria-hidden="true"
          >
            {hasAttention ? needsHuman : active}
          </span>
        ) : undefined,
      onClick: () => openNavigation(onOpenPrWatches),
    });
  }
  if (
    projectFeaturesEnabled &&
    primaryNavItems.has('workflows') &&
    workflowsEnabled
  ) {
    primaryNavEntries.push({
      key: 'workflows',
      label: t('sidebar.workflows'),
      active: activePage === 'workflows',
      icon: <WorkflowIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(onOpenWorkflows),
    });
  }
  if (projectFeaturesEnabled && primaryNavItems.has('goals')) {
    primaryNavEntries.push({
      key: 'goals',
      label: t('sidebar.goals'),
      active: activePage === 'goals',
      icon: <TargetIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(onOpenGoals),
    });
  }
  if (
    projectFeaturesEnabled &&
    primaryNavItems.has('artifacts') &&
    onOpenArtifacts
  ) {
    primaryNavEntries.push({
      key: 'artifacts',
      label: t('workspaceArtifactLibrary.title'),
      active: activePage === 'artifacts',
      testId: 'sidebar-artifacts-nav',
      icon: <FolderKanbanIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(onOpenArtifacts),
    });
  }
  if (primaryNavItems.has('managed') && onOpenManagedSessions) {
    primaryNavEntries.push({
      key: 'managed',
      label: t('managed.title'),
      active: activePage === 'managed',
      icon: <BotIcon size={16} strokeWidth={1.2} />,
      onClick: () => openNavigation(onOpenManagedSessions),
    });
  }
  for (const item of primaryNavCustomItems) {
    const isActive = item.renderContent
      ? activePage === toCustomSidebarPageKey(item.id)
      : Boolean(item.active);
    primaryNavEntries.push({
      key: toCustomSidebarPageKey(item.id),
      label: item.label,
      active: isActive,
      disabled: item.disabled,
      customId: item.id,
      icon: item.icon,
      onClick: () =>
        openNavigation(() => {
          if (onSelectCustomItem) return onSelectCustomItem(item);
          if (mobileOpen) onMobileClose?.();
          return item.onClick?.();
        }),
    });
  }
  const primaryNavigation = !railLayout && hasScrollingPrimaryNav && (
    <SidebarPrimaryNav entries={primaryNavEntries} collapsed={collapsed}>
      {primaryNavOptions?.render?.()}
    </SidebarPrimaryNav>
  );
  const topRowCollapse = {
    showTopCollapseToggle,
    railLayout,
    collapsed,
    mobileOpen,
    homePreviewOpen,
    hasFooterCollapseItem: footerItems.has('collapse'),
    onMobileClose,
    onCollapsedChange,
  };
  const footerCollapseShown = isFooterCollapseShown(topRowCollapse);
  const collapseControl = (mobileOpen || footerCollapseShown) && (
    <SidebarCollapseButton
      railLayout={railLayout}
      mobileOpen={mobileOpen}
      navigationExpanded={navigationExpanded}
      onMobileClose={onMobileClose}
      onCollapsedChange={onCollapsedChange}
    />
  );
  const slots = footerOptions?.slots;
  const moreExtra =
    railLayout && !phoneNav && resolveSidebarSlot(slots?.moreExtra);
  const settingsEntryEnabled =
    footer !== false &&
    footerItems.has('settings') &&
    (Boolean(customSettingsHandler) ||
      (canOpenSettings ?? projectFeaturesEnabled));
  const railSettingsVisible = railLayout && settingsEntryEnabled;
  const handleSettingsClick = () => {
    if (customSettingsHandler) {
      setMoreOpen(false);
      setHomePreviewOpen(false);
      if (mobileOpen) onMobileClose?.();
      customSettingsHandler();
      return;
    }
    openNavigation(onOpenSettings);
  };
  const railHealthStripContext = homeHidden || sectionView;
  const overloadInRail = overloadPaused && railHealthStripContext;
  const diskInRail = sidebarResources.hasRailAlert && railHealthStripContext;
  const railHealthStripCount = railHealthStripContext
    ? sidebarResources.railStripCount
    : 0;
  const railResourceStatusLevel = overloadPaused
    ? 'critical'
    : sidebarResources.headroom.highestLevel;
  const compactRail =
    railLayout &&
    !mobileOpen &&
    !hasFooterRender &&
    !slots?.above &&
    !slots?.primary &&
    !slots?.actions;
  const showRailResourceTrigger =
    railLayout &&
    !mobileOpen &&
    footerItems.has('daemonStatus') &&
    sidebarResources.headroom.hasAny;
  const themeControl = footerItems.has('theme')
    ? {
        theme,
        onThemeChange: (next: WebShellTheme) => {
          onThemeChange(next);
          setMoreOpen(false);
        },
      }
    : null;
  const languageControl = showsLanguageControl &&
    commandPalette?.languageAction && (
      <LanguageSwitcher
        language={language}
        onChange={commandPalette.languageAction.change}
        showLabel={railLayout && !phoneNav}
        className={
          phoneNav
            ? 'grid size-11 shrink-0 place-items-center'
            : styles.collapseButton
        }
      />
    );
  const settingsVersion =
    phoneNav && railSettingsVisible && footerItems.has('version')
      ? versionLabel
      : '';
  const daemonStatus = footerItems.has('daemonStatus') && (
    <DaemonStatusFooterButton
      buttonClassName={styles.collapseButton}
      railLayout={railLayout}
      active={activePage === 'status'}
      healthStatus={daemonHealthStatus}
      issueCount={daemonIssueCount}
      resourceSummaryText={sidebarResources.summaryText}
      onClick={() => openNavigation(onOpenDaemonStatus)}
    />
  );
  const sessionsOverviewEntryVisible = !phoneNav && showOverview;
  const workspacesOverviewEntryVisible =
    !sectionView &&
    Boolean(onOpenWorkspacesOverview) &&
    !lockedWorkspaceCwd &&
    footerItems.has('workspacesOverview');
  const splitViewEntryVisible =
    projectFeaturesEnabled && canOpenSplitView && footerItems.has('splitView');
  const daemonStatusEntryVisible = !phoneNav && footerItems.has('daemonStatus');
  const customFooterItems = footerCustomItems.map((item) => ({
    id: item.id,
    label: item.label,
    icon: item.icon,
    active: item.renderContent
      ? activePage === toCustomSidebarPageKey(item.id)
      : Boolean(item.active),
    disabled: item.disabled,
    onClick: () =>
      openNavigation(() => {
        if (onSelectCustomItem) return onSelectCustomItem(item);
        return item.onClick?.();
      }),
  }));
  const showFooter = footer !== false || mobileOpen || footerCollapseShown;
  const footerContent = showFooter && (
    <SidebarFooter
      railLayout={railLayout}
      collapsed={collapsed}
      footerCompact={footerCompact}
      versionLabel={versionLabel}
      showVersion={footerItems.has('version') && !settingsVersion}
      updateSlot={
        railLayout ? (
          <div ref={setUpdateSlot} />
        ) : (
          showUpdate && (
            <UpdateControl
              client={workspace.client}
              collapsed={collapsed && !mobileOpen}
              currentVersion={
                workspace.capabilities?.qwenCodeVersion || qwenCodeVersion
              }
              onError={onError}
              onDaemonVersionChanged={() => {
                void workspace.refreshCapabilities?.().catch(() => {});
              }}
              restartUnreachableCapMs={
                hasManagedAppMarker()
                  ? MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS
                  : undefined
              }
            />
          )
        )
      }
      primaryExtra={!railLayout && footerOptions?.render?.()}
      settingsVisible={settingsEntryEnabled && !phoneNav}
      settingsActive={activePage === 'settings'}
      moreExtra={moreExtra}
      onSettingsClick={handleSettingsClick}
      themeControl={phoneNav ? null : themeControl}
      appearanceActions={
        <>
          {!phoneNav && languageControl}
          {footerItems.has('fontScale') && (
            <FontSizeQuickSwitcher
              compact={
                !railLayout && !mobileOpen && (collapsed || footerCompact)
              }
              showLabel={railLayout}
              menuRow={railLayout && !phoneNav}
              buttonClassName={styles.collapseButton}
            />
          )}
        </>
      }
      actions={
        <FooterViewActions
          railLayout={railLayout}
          activePage={activePage}
          sessionsOverviewVisible={sessionsOverviewEntryVisible}
          workspacesOverviewVisible={workspacesOverviewEntryVisible}
          splitViewVisible={splitViewEntryVisible}
          daemonStatus={daemonStatusEntryVisible && daemonStatus}
          onOpenSessions={() => openNavigation(onOpenSessions)}
          onOpenWorkspacesOverview={() =>
            openNavigation(onOpenWorkspacesOverview)
          }
          onOpenSplitView={() => openNavigation(onOpenSplitView)}
        />
      }
      customItems={customFooterItems}
      localFilesSlot={
        railLayout ? (
          <div ref={setLocalFilesSlot} />
        ) : footerItems.has('localFiles') &&
          isPageOriginDaemon(workspace.baseUrl) ? (
          <LocalFilesControl
            triggerClassName={styles.collapseButton}
            workspaces={workspaces}
          />
        ) : null
      }
      pairFileControls={phoneNav}
      desktopRelaySlot={
        railLayout ? (
          <div ref={setDesktopRelaySlot} />
        ) : footerItems.has('desktopRelay') &&
          isPageOriginDaemon(workspace.baseUrl) ? (
          <DesktopRelayControl
            triggerClassName={styles.collapseButton}
            workspaces={workspaces}
            showWhenIdle={Boolean(
              (footer !== false && footer?.items?.includes('desktopRelay')) ||
                workspace.capabilities?.features?.includes(
                  'client_mcp_over_ws',
                ),
            )}
          />
        ) : null
      }
      collapseControl={collapseControl}
    />
  );

  const resolveSessionDetailsModel = (
    target: Pick<
      ActionSheetTarget,
      | 'session'
      | 'identity'
      | 'standalone'
      | 'workspaceLabel'
      | 'childSessionCount'
      | 'stack'
    >,
  ) => {
    const latestFromCatalog = (identity: string) => {
      const matches = (candidate: DaemonSessionSummary) =>
        getIdentityForSession(candidate) === identity;
      return (
        sessions.find(matches) ??
        pinnedSessions.find(matches) ??
        secondaryActiveSessions.find(matches)
      );
    };
    const { standalone, workspaceLabel } = target;
    const session = standalone
      ? target.session
      : applyOptimisticPin(
          latestFromCatalog(target.identity) ?? target.session,
        );
    const sessionIdentity = target.identity;
    const stack = isPrimaryStackSession(session)
      ? sessionTree.stacks.get(session.sessionId)
      : target.stack && {
          ...target.stack,
          stackMembers: target.stack.stackMembers.map(
            (member) =>
              latestFromCatalog(getIdentityForSession(member)) ?? member,
          ),
        };
    const label = getSessionLabel(session, t('sidebar.untitledSession'));
    const stamp = sessionSortStamp(session, sessionSort);
    const time = stamp ? formatDateTime(stamp) : '';
    const completedUnread =
      !standalone &&
      !isCurrentSession(session) &&
      completedUnreadIds.has(sessionIdentity);
    const liveStarting =
      livePresence?.state === 'starting' &&
      (livePresence.coordinator?.sessionId === session.sessionId ||
        (livePresence.callId !== undefined &&
          session.sourceId === `realtime_voice:${livePresence.callId}`));
    const sheetCwd =
      nonEmptyCwd(getSessionWorkspaceCwd(session)) ?? session.workspaceCwd;
    const sheetReadOnly =
      Boolean(standalone) ||
      resolveSessionWorkspaceScope(session).kind === 'untrusted';
    return {
      rawSession: session,
      session: { ...session, workspaceCwd: sheetCwd },
      label,
      time,
      completedUnread,
      onRefreshPr: getSessionPrRefreshAction(session, {
        standalone: Boolean(standalone),
      }),
      prActions: getSessionPrActions(session, {
        standalone: Boolean(standalone),
      }),
      readOnly: sheetReadOnly,
      parentSession: getParentSessionDetails(session, sheetCwd, sheetReadOnly),
      stack: getSessionStackDetails(
        session,
        stack ?? stacksByIdentity.get(sessionIdentity),
        sheetCwd,
        sheetReadOnly,
      ),
      childSessionCount: target.childSessionCount,
      // Mirror the desktop details popover: the starting spinner outranks run
      // dots, not actionable approval/question cues.
      statusLabel:
        liveStarting &&
        !session.isWaitingForPermission &&
        !session.isWaitingForUserQuestion
          ? t('live.state.starting')
          : undefined,
      suppressStatusDot: liveStarting,
      workspaceLabel,
    };
  };

  const actionSheetModel = (() => {
    if (!actionSheetTarget) return null;
    const resolved = resolveSessionDetailsModel(actionSheetTarget);
    const { rawSession: session } = resolved;
    const { standalone, ambiguousId } = actionSheetTarget;
    const items = buildSessionActions(session, standalone, {
      touch: true,
      recent: actionSheetTarget.recent,
      ambiguousId,
      returnFocusEl: actionSheetTarget.returnFocusEl,
    });
    const showGroup = items.some((item) => item.id === 'group');
    const watch = describeSessionWatch(
      autofixPrCtx,
      session.prs ?? [],
      t,
      true,
    );

    const selectedColor =
      session.color && SESSION_GROUP_COLORS.includes(session.color)
        ? session.color
        : null;
    const selectedGroupId =
      !selectedColor &&
      session.groupId &&
      menuGroupsWorkspaceCwd === getSessionWorkspaceCwd(session) &&
      menuGroups.some((entry) => entry.id === session.groupId)
        ? session.groupId
        : null;

    return {
      ...resolved,
      watchStatus: watch?.detail,
      items,
      groupPicker: showGroup
        ? {
            loading: actionSheetGroupsLoading,
            groups:
              menuGroupsWorkspaceCwd === getSessionWorkspaceCwd(session)
                ? menuGroups
                : [],
            colorOptions: menuColorOptions,
            selectedGroupId,
            selectedColor,
            onLoad: () => loadGroupCatalogForSession(session),
            onAssignGroup: (groupId: string | null) =>
              assignSessionGroup(session, groupId),
            onAssignColor: (color: DaemonSessionGroupPresetColor) =>
              assignSessionColor(session, color),
            onCreateGroup: () => handleCreateGroupForSession(session),
          }
        : undefined,
    };
  })();

  const detailsDialogModel = detailsDialogTarget
    ? resolveSessionDetailsModel(detailsDialogTarget)
    : null;

  const statusBadge = collapsedSessionStatus ? (
    <span
      className={cx(
        styles.collapsedSessionStatusDot,
        collapsedSessionStatus === 'approval' &&
          styles.collapsedSessionStatusApproval,
        collapsedSessionStatus === 'question' &&
          styles.collapsedSessionStatusQuestion,
      )}
      data-web-shell-collapsed-session-status={collapsedSessionStatus}
    />
  ) : undefined;
  const Navigation = phoneNav ? SidebarNavigationSheet : SidebarRail;
  const showDock = railLayout && !phoneNav && !homeHidden;
  const waterline =
    showDock &&
    !sectionView &&
    !selectionMode &&
    sidebarResources.hasStrips &&
    renderHealthStrips();
  const navigationTrigger = phoneNav && (
    <button
      ref={homeTriggerRef}
      type="button"
      className={styles.navigationTrigger}
      data-web-shell-navigation-trigger
      aria-label={
        collapsedSessionStatusLabel
          ? `${t('sidebar.navigation')}: ${collapsedSessionStatusLabel}`
          : t('sidebar.navigation')
      }
      aria-haspopup="dialog"
      aria-expanded={moreOpen}
      onClick={() => setMoreOpen(true)}
    >
      <LayoutGridIcon size={20} />
      {statusBadge}
    </button>
  );
  const searchManagedSnapshot =
    managedWorkspaces && !sectionView ? managedSidebarSnapshot : undefined;
  const phoneDrawerClose = phoneNav && !moreOpen && collapseControl && (
    <span className={styles.mobileDrawerClose}>{collapseControl}</span>
  );
  const actionQueue = useSidebarActionQueue({
    visible:
      sessionCatalogRequestsEnabled &&
      workspaceQualifiedRestCoreEnabled &&
      managedWorkspaces === undefined &&
      !isManagedWorkspaceFilter(workspaceFilter) &&
      !sectionView &&
      sessionSource !== 'channel' &&
      !selectionMode &&
      !archivedExpanded &&
      !searchOpen &&
      !activityOpen &&
      ((containerWidth ?? viewportWidth) > 760 || Boolean(mobileOpen)) &&
      (railLayout
        ? !homeHidden || homePreviewOpen
        : !collapsed || collapsedSessionsOpen),
    client: workspace.client,
    daemonScope: workspaceOrderScope,
    workspaces:
      providedWorkspaces ?? connection.capabilities?.workspaces ?? workspaces,
    lockedWorkspaceCwd,
    includeStandalone: standaloneSessionsSupported,
    organizationEnabled,
    sortBy: recencySort,
    sessions: statusSessions,
    attentionReady:
      daemonAvailable && !connection.error && !connection.catchingUp && !error,
    liveStateCwds: liveStateWorkspaceCwds,
    standaloneSessions: standaloneAttention.treeSessions,
    onStandaloneSessions: standaloneAttention.onQueue,
    refreshKey: workspaceSessionsReloadToken,
    standaloneRefreshKey: standaloneRefreshKey + standaloneSessionsReloadToken,
    autofix: autofixPrCtx,
    currentIdentity: currentRowIdentity,
    onSelect: async (session, current) => {
      setHomePreviewOpen(false);
      setCollapsedSessionsOpen(false);
      if (session.workspaceCwd) {
        handleLoadSession(
          session.sessionId,
          session.workspaceCwd,
          session.artifactCount,
        );
      } else if (current && !connection.error) {
        runNavigationWithGuard(() => onSelectCurrentSession?.());
      } else {
        try {
          await handleLoadStandaloneSession?.(
            session.sessionId,
            session.displayName,
          );
        } catch (error) {
          if (!isAbortError(error)) onError(error, t('session.loadFailed'));
        }
      }
    },
  });
  const sidebarTree = (
    <>
      {searchOpen && searchEnabled && (
        <SessionSearchDialog
          sortBy={catalogSort}
          capabilityFeatures={connection.capabilities?.features}
          commandPalette={resolvedCommandPalette}
          client={workspace.client}
          workspaces={projectWorkspaces}
          initialSessions={sessions}
          primaryWorkspaceCwd={primaryWorkspaceCwd}
          includeStandalone={standaloneSessionsVisible}
          catalogKey={`${workspaceSessionsReloadToken}:${sessions
            .map((session) => session.sessionId)
            .sort()
            .join('|')}`}
          source={selectedSessionSource}
          organizationEnabled={organizationEnabled}
          qualified={workspaceQualifiedRestCoreEnabled}
          restoreFocus={searchTriggerRef.current}
          customContent={sessionContent}
          managedCandidates={searchManagedSnapshot?.searchCandidates}
          managedActive={Boolean(
            searchManagedSnapshot && !currentSessionActive,
          )}
          activeManagedWorkspaceId={searchManagedSnapshot?.activeWorkspaceId}
          managedLoading={searchManagedSnapshot?.searchLoading}
          managedFailed={searchManagedSnapshot?.searchFailed}
          managedTruncated={searchManagedSnapshot?.searchTruncated}
          onRetryManaged={searchManagedSnapshot?.onRetrySearch}
          onManagedSearchScopeChange={
            searchManagedSnapshot?.onSearchScopeChange
          }
          additionalContent={
            managedWorkspaces && !sectionView && !managedSidebarSnapshot ? (
              <div ref={setManagedSearchSlot} />
            ) : undefined
          }
          onQueryChange={(query) => {
            onSearchQueryChange?.(sectionView ? '' : query);
          }}
          onClose={() => {
            setSearchOpen(false);
            onSearchQueryChange?.('');
          }}
          onSelect={({ session, workspaceCwd }) => {
            if (workspaceCwd)
              handleLoadSession(
                session.sessionId,
                workspaceCwd,
                session.artifactCount,
              );
            else
              void Promise.resolve(
                handleLoadStandaloneSession?.(
                  session.sessionId,
                  session.displayName,
                ),
              ).catch((error) => onError(error, t('sidebar.switchFailed')));
          }}
        />
      )}
      <SidebarShell
        asideRef={sidebarRef}
        railLayout={railLayout}
        collapsed={railLayout ? homeHidden : collapsed}
        withVersion={footerItems.has('version') || Boolean(showUpdate)}
        isResizing={isResizing}
        mobileOpen={mobileOpen}
        containerWidth={containerWidth}
        narrow={isNarrowSidebar}
        ultraNarrow={isUltraNarrowHost}
        actionSheet={useActionSheet}
        width={sidebarWidth}
        minWidth={sidebarMinWidth}
        onResizePointerDown={startResize}
      >
        {groupMenu && (
          <div
            ref={groupMenuRef}
            className={styles.groupMenu}
            role="menu"
            data-web-shell-session-group-menu=""
            aria-label={t('sidebar.sessionGroup')}
            style={{ top: groupMenu.top, left: groupMenu.left }}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={handleGroupMenuKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button
              className={cx(
                styles.groupMenuItem,
                groupMenuUngroupedSelected && styles.groupMenuItemActive,
              )}
              type="button"
              role="menuitemradio"
              aria-checked={groupMenuUngroupedSelected}
              onClick={() => assignSessionGroup(groupMenu.session, null)}
            >
              <span className={styles.groupMenuEmptyDot} />
              <span className={styles.groupMenuName}>
                {t('sidebar.groupUngrouped')}
              </span>
              {groupMenuUngroupedSelected && (
                <span className={styles.groupMenuCheck}>✓</span>
              )}
            </button>
            {menuColorOptions.map((color) => {
              const selected = groupMenuSelectedColor === color;
              return (
                <button
                  key={`color:${color}`}
                  className={cx(
                    styles.groupMenuItem,
                    selected && styles.groupMenuItemActive,
                  )}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() => assignSessionColor(groupMenu.session, color)}
                >
                  <span
                    className={cx(
                      styles.groupMenuDot,
                      getGroupColorClass(color),
                    )}
                  />
                  <span className={styles.groupMenuName}>
                    {t(`sidebar.groupColor.${color}`)}
                  </span>
                  {selected && <span className={styles.groupMenuCheck}>✓</span>}
                </button>
              );
            })}
            {menuGroups.map((group) => {
              const selected = groupMenuSelectedGroupId === group.id;
              return (
                <button
                  key={group.id}
                  className={cx(
                    styles.groupMenuItem,
                    selected && styles.groupMenuItemActive,
                  )}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() =>
                    assignSessionGroup(groupMenu.session, group.id)
                  }
                >
                  <span
                    className={cx(
                      styles.groupMenuDot,
                      getGroupColorClass(group.color),
                    )}
                    style={getGroupColorStyle(group.color)}
                  />
                  <span className={styles.groupMenuName}>{group.name}</span>
                  {selected && <span className={styles.groupMenuCheck}>✓</span>}
                </button>
              );
            })}
            <div className={styles.groupMenuSeparator} />
            <button
              className={styles.groupMenuItem}
              type="button"
              role="menuitem"
              onClick={() => handleCreateGroupForSession(groupMenu.session)}
            >
              <span className={styles.groupMenuIcon}>
                <IconNewChat />
              </span>
              <span className={styles.groupMenuName}>
                {t('sidebar.groupCreate')}
              </span>
            </button>
          </div>
        )}
        <PrConsoleOpenerContext.Provider value={openPrConsole}>
          <SessionActionSheet
            open={actionSheetModel !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                closeActionSheet();
              }
            }}
            session={actionSheetModel?.session ?? null}
            label={actionSheetModel?.label ?? ''}
            time={actionSheetModel?.time ?? ''}
            completedUnread={actionSheetModel?.completedUnread ?? false}
            onRefreshPr={actionSheetModel?.onRefreshPr}
            prActions={actionSheetModel?.prActions}
            statusLabel={actionSheetModel?.statusLabel}
            watchStatus={actionSheetModel?.watchStatus}
            suppressStatusDot={actionSheetModel?.suppressStatusDot}
            workspaceLabel={actionSheetModel?.workspaceLabel}
            parentSession={actionSheetModel?.parentSession}
            childSessionCount={actionSheetModel?.childSessionCount}
            stack={actionSheetModel?.stack}
            readOnly={actionSheetModel?.readOnly}
            showDetails={sessionActionItems.has('details')}
            actions={actionSheetModel?.items ?? []}
            groupPicker={actionSheetModel?.groupPicker}
            returnFocusEl={actionSheetTarget?.returnFocusEl ?? null}
          />
        </PrConsoleOpenerContext.Provider>
        {detailsDialogModel && (
          <DialogShell
            title={detailsDialogModel.label}
            size="md"
            modalRestoreFocusRef={groupMenuTriggerRef}
            onClose={() => setDetailsDialogTarget(null)}
          >
            <div data-web-shell-session-details-dialog="">
              <SessionDetailsContent
                session={detailsDialogModel.session}
                label={detailsDialogModel.label}
                time={detailsDialogModel.time}
                completedUnread={detailsDialogModel.completedUnread}
                statusLabel={detailsDialogModel.statusLabel}
                suppressStatusDot={detailsDialogModel.suppressStatusDot}
                workspaceLabel={detailsDialogModel.workspaceLabel}
                parentSession={detailsDialogModel.parentSession}
                childSessionCount={detailsDialogModel.childSessionCount}
                stack={detailsDialogModel.stack}
                readOnly={detailsDialogModel.readOnly}
                onRefreshPr={detailsDialogModel.onRefreshPr}
                prActions={detailsDialogModel.prActions}
                onOpenPrConsole={prConsoleOpener(detailsDialogModel.session)}
                onLoadTitleHistory={loadTitleHistory(
                  detailsDialogModel.session,
                )}
                onOpenTitleHistory={
                  !detailsDialogModel.readOnly &&
                  canRenameSession(detailsDialogModel.session)
                    ? () => openRenameDialog(detailsDialogModel.session)
                    : undefined
                }
                variant="sheet"
                resetSignal
                onActionTriggered={() => setDetailsDialogTarget(null)}
              />
            </div>
          </DialogShell>
        )}
        {renameDialogTarget && (
          <SessionRenameDialog
            value={renameDialogTarget.value}
            busy={busySessionIds.has(
              getIdentityForSession(renameDialogTarget.session),
            )}
            onChange={(value) =>
              setRenameDialogTarget((current) =>
                current ? { ...current, value } : null,
              )
            }
            onSubmit={(displayName) => {
              const target = renameDialogTarget.session;
              setRenameDialogTarget(null);
              submitSessionRename(target, displayName);
            }}
            onClose={() => setRenameDialogTarget(null)}
            onSuggestTitle={suggestTitle(renameDialogTarget.session)}
            onLoadTitleHistory={loadTitleHistory(renameDialogTarget.session)}
            titleHistoryCacheKey={`${getSessionWorkspaceCwd(renameDialogTarget.session) ?? ''}:${renameDialogTarget.session.sessionId}:${renameDialogTarget.session.displayName ?? ''}`}
          />
        )}
        {deleteCandidate && (
          <DialogShell
            title={t('delete.title')}
            size="sm"
            onClose={() => setDeleteCandidate(null)}
          >
            <div className={styles.confirmContent}>
              <p className={styles.confirmDescription}>
                {t('sidebar.deleteConfirmDescription', {
                  name: deleteCandidateLabel,
                })}
              </p>
              <DeleteSessionChildrenSection
                mode="single"
                impact={deleteChildren.single.impact}
                includeChildren={deleteChildren.single.includeChildren}
                onIncludeChildrenChange={
                  deleteChildren.single.setIncludeChildren
                }
                rootHasWorktree={hasLiveManagedWorktree(deleteCandidate)}
                rootIncludesCurrent={isCurrentSession(deleteCandidate)}
              />
              <div className={styles.confirmActions}>
                <button
                  className={styles.secondaryButton}
                  type="button"
                  onClick={() => setDeleteCandidate(null)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  className={styles.dangerButton}
                  type="button"
                  onClick={confirmDeleteSession}
                >
                  {t('sidebar.delete')}
                </button>
              </div>
            </div>
          </DialogShell>
        )}
        {bindPrDialog.candidate && (
          <BindSessionPrDialog
            workspaceCwd={getSessionWorkspaceCwd(bindPrDialog.candidate) ?? ''}
            busy={bindPrDialog.submitting}
            error={bindPrDialog.error}
            boundPrs={bindPrDialog.candidate.prs}
            unbindingPrNumber={bindPrDialog.unbindingPrNumber}
            onSubmit={bindPrDialog.submitBind}
            onUnbind={
              sessionPrUnbindEnabled ? bindPrDialog.submitUnbind : undefined
            }
            onClose={bindPrDialog.close}
          />
        )}
        {portableDialog}
        {moveCandidate && (
          <MoveSessionDialog
            targets={getMoveTargets(moveCandidate)}
            busy={moveSubmitting}
            error={moveError}
            hasWorktreeSession={
              moveCandidate.worktree !== undefined &&
              moveCandidate.worktree.worktreeRemoved === undefined
            }
            onSubmit={(targetCwd) => void submitMove(moveCandidate, targetCwd)}
            onClose={() => {
              if (!moveSubmitting) setMoveCandidate(null);
            }}
          />
        )}
        {bulkMove.candidate && (
          <MoveSessionDialog
            targets={bulkMove.candidate.targets}
            busy={bulkWorking}
            error={bulkMove.error}
            sessionCount={bulkMove.candidate.sessions.length}
            skippedCount={bulkMove.candidate.skippedCount}
            hasWorktreeSession={bulkMove.candidate.sessions.some(
              (session) =>
                session.worktree !== undefined &&
                session.worktree.worktreeRemoved === undefined,
            )}
            onSubmit={(targetCwd) => void bulkMove.confirmBulkMove(targetCwd)}
            onClose={() => {
              if (!bulkWorking) bulkMove.reset();
            }}
          />
        )}
        {bulkDeleteCandidate && (
          <DialogShell
            title={t('sidebar.bulkDeleteConfirmTitle', {
              count: bulkDeleteCandidate.sessions.length,
            })}
            size="sm"
            onClose={() => {
              if (!bulkWorking) setBulkDeleteCandidate(null);
            }}
          >
            <div className={styles.confirmContent}>
              <p className={styles.confirmDescription}>
                {t('sidebar.bulkDeleteConfirmDescription', {
                  count: bulkDeleteCandidate.sessions.length,
                })}
              </p>
              <DeleteSessionChildrenSection
                mode="bulk"
                impact={deleteChildren.bulk.impact}
                includeChildren={deleteChildren.bulk.includeChildren}
                onIncludeChildrenChange={deleteChildren.bulk.setIncludeChildren}
                rootHasWorktree={hasAnyLiveManagedWorktree(
                  bulkDeleteCandidate.sessions,
                )}
                rootIncludesCurrent={bulkDeleteCandidate.sessions.some(
                  (session) => isCurrentSession(session),
                )}
              />
              {bulkDeleteCandidate.sessions.some((session) =>
                isCurrentSession(session),
              ) && (
                <p className={styles.confirmDescription}>
                  {t('sidebar.bulkDeleteIncludesCurrent')}
                </p>
              )}
              <BulkDeleteReview
                candidate={bulkDeleteCandidate}
                catalog={latestCatalogByIdentity}
                includeChildren={deleteChildren.bulk.includeChildren}
                identity={getIdentityForSession}
                label={getSessionLabel}
                isCurrent={isCurrentSession}
                workspace={getSessionWorkspaceCwd}
              />
              <div className={styles.confirmActions}>
                <button
                  className={styles.secondaryButton}
                  type="button"
                  disabled={bulkWorking}
                  onClick={() => setBulkDeleteCandidate(null)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  className={styles.dangerButton}
                  type="button"
                  disabled={bulkWorking}
                  onClick={() => void confirmBulkDelete()}
                >
                  {t('sidebar.delete')}
                </button>
              </div>
            </div>
          </DialogShell>
        )}
        {workspaceRenameCandidate && (
          <WorkspaceRenameDialog
            key={workspaceRenameCandidate.id}
            workspace={workspaceRenameCandidate}
            busy={workspaceRenameSubmitting}
            onSubmit={(displayName) => void confirmWorkspaceRename(displayName)}
            onClose={() => {
              if (!workspaceRenameSubmitting) setWorkspaceRenameCandidate(null);
            }}
          />
        )}
        <WorkspaceRemovalDialog
          removal={workspaceRemoval}
          currentSessionInCandidate={
            Boolean(connection.sessionId) &&
            connection.workspaceCwd === workspaceRemoval.candidate?.cwd
          }
        />
        {groupEditor && (
          <DialogShell
            title={groupEditorTitle}
            size="sm"
            onClose={closeGroupEditor}
          >
            <form
              className="flex flex-col gap-6"
              onSubmit={(event) => {
                event.preventDefault();
                saveGroupEditor();
              }}
            >
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="session-group-name">
                    {t('sidebar.groupNamePrompt')}
                  </FieldLabel>
                  <Input
                    id="session-group-name"
                    value={groupName}
                    autoFocus
                    maxLength={64}
                    onChange={(event) => setGroupName(event.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="session-group-color">
                    {t('sidebar.groupColor')}
                  </FieldLabel>
                  <Select
                    value={
                      customGroupColor ? CUSTOM_GROUP_COLOR_OPTION : groupColor
                    }
                    onValueChange={(value) => {
                      setGroupColor(
                        value === CUSTOM_GROUP_COLOR_OPTION
                          ? lastValidCustomGroupColor
                          : (value as DaemonSessionGroupPresetColor),
                      );
                    }}
                  >
                    <SelectTrigger id="session-group-color" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {groupColorChoices.map((color) => (
                          <SelectItem key={color} value={color}>
                            {t(`sidebar.groupColor.${color}`)}
                          </SelectItem>
                        ))}
                        <SelectItem value={CUSTOM_GROUP_COLOR_OPTION}>
                          {t('sidebar.groupColor.custom')}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                {customGroupColor && (
                  <Field>
                    <FieldLabel htmlFor="session-group-hex-color">
                      {t('sidebar.groupColor.hex')}
                    </FieldLabel>
                    <div className={styles.groupCustomColorRow}>
                      <Input
                        className={styles.groupColorPicker}
                        type="color"
                        value={lastValidCustomGroupColor}
                        aria-label={t('sidebar.groupColor.picker')}
                        onChange={(event) => {
                          const value =
                            event.target.value.toLowerCase() as DaemonSessionGroupHexColor;
                          setLastValidCustomGroupColor(value);
                          setGroupColor(value);
                        }}
                      />
                      <Input
                        id="session-group-hex-color"
                        value={groupColor}
                        maxLength={7}
                        spellCheck={false}
                        aria-invalid={normalizedGroupColor === undefined}
                        onChange={(event) => {
                          const raw = event.target.value;
                          const trimmed = raw.trim();
                          const value = (
                            trimmed && !trimmed.startsWith('#')
                              ? `#${trimmed}`
                              : raw
                          ) as DaemonSessionGroupColor;
                          setGroupColor(value);
                          const normalized = normalizeHexColorInput(value);
                          if (normalized) {
                            setLastValidCustomGroupColor(normalized);
                          }
                        }}
                      />
                    </div>
                    {normalizedGroupColor === undefined && (
                      <span className={styles.groupColorError} role="alert">
                        {t('sidebar.groupColor.invalid')}
                      </span>
                    )}
                  </Field>
                )}
              </FieldGroup>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={groupBusy}
                  onClick={closeGroupEditor}
                >
                  {t('common.cancel')}
                </Button>
                <Button type="submit" disabled={!canSaveGroup}>
                  {t('common.save')}
                </Button>
              </div>
            </form>
          </DialogShell>
        )}
        {deleteGroupCandidate && (
          <DialogShell
            title={t('sidebar.groupDelete')}
            size="sm"
            onClose={() => {
              if (!groupBusy) setDeleteGroupCandidate(null);
            }}
          >
            <div className={styles.confirmContent}>
              <p className={styles.confirmDescription}>
                {t('sidebar.groupDeleteConfirm', {
                  name: deleteGroupCandidateLabel,
                })}
              </p>
              <div className={styles.confirmActions}>
                <button
                  className={styles.secondaryButton}
                  type="button"
                  disabled={groupBusy}
                  onClick={() => setDeleteGroupCandidate(null)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  className={styles.dangerButton}
                  type="button"
                  disabled={groupBusy}
                  onClick={confirmDeleteGroup}
                >
                  {t('sidebar.groupDelete')}
                </button>
              </div>
            </div>
          </DialogShell>
        )}
        {railLayout && (
          <Navigation
            languageControl={phoneNav ? languageControl : undefined}
            themeControl={themeControl}
            versionLabel={settingsVersion}
            daemonStatus={daemonStatus}
            promoteLive={liveVoiceEnabled}
            entries={primaryNavEntries}
            mobileOpen={mobileOpen}
            theme={theme}
            disconnected={connection.status === 'disconnected'}
            statusLevel={railResourceStatusLevel}
            aboveFooter={
              !phoneNav &&
              !homePreviewOpen &&
              (resolveSidebarSlot(slots?.above) ?? footerOptions?.render?.())
            }
            expandedFooter={
              showDock && !compactRail
                ? {
                    waterline,
                    primary: resolveSidebarSlot(slots?.primary),
                    actions: resolveSidebarSlot(slots?.actions),
                    versionLabel: footerItems.has('version')
                      ? versionLabel
                      : undefined,
                  }
                : undefined
            }
            railFooterSlot={
              homeHidden || compactRail
                ? resolveSidebarSlot(slots?.railFooter)
                : undefined
            }
            collapsedHeadroom={
              showRailResourceTrigger && (
                <DaemonResourcePills
                  variant="rail"
                  headroom={sidebarResources.headroom}
                  language={language}
                  statusLevel={railResourceStatusLevel}
                  statusLabel={
                    overloadPaused ? t('sidebar.overloadPaused') : undefined
                  }
                  onInspect={(target) =>
                    openNavigation(
                      (target === 'metrics'
                        ? onInspectOverload
                        : onInspectDiskSpace) ?? onOpenDaemonStatus,
                    )
                  }
                />
              )
            }
            settingsActive={activePage === 'settings'}
            home={{
              statusLabel: collapsedSessionStatusLabel,
              active: activePage === 'home',
              expanded: !homeHidden || homePreviewOpen,
              previewAvailable: homePreviewAvailable,
              badge: statusBadge,
              triggerRef: homeTriggerRef,
              onClick: () => openNavigation(onOpenHome, true),
              onPointerEnter: (event) => {
                if (event.pointerType === 'mouse' && homePreviewAvailable) {
                  setMoreOpen(false);
                  setHomePreviewOpen(true);
                }
              },
            }}
            healthStrips={!homePreviewOpen && renderHealthStrips(true)}
            overloadInRail={overloadInRail}
            diskInRail={diskInRail}
            healthStripCount={railHealthStripCount}
            hasBaseMoreContent={hasBaseMoreContent || Boolean(moreExtra)}
            moreActive={
              (sessionsOverviewEntryVisible && activePage === 'sessions') ||
              (workspacesOverviewEntryVisible && activePage === 'workspaces') ||
              (daemonStatusEntryVisible && activePage === 'status') ||
              customFooterItems.some((item) => item.active)
            }
            moreOpen={moreOpen}
            onMoreOpenChange={setMoreOpen}
            settingsVisible={railSettingsVisible}
            onSettingsClick={handleSettingsClick}
            moreContent={footerContent}
            moreExtras={
              <>
                {showUpdate && (
                  <UpdateControl
                    client={workspace.client}
                    collapsed={false}
                    currentVersion={
                      workspace.capabilities?.qwenCodeVersion || qwenCodeVersion
                    }
                    onError={onError}
                    onDaemonVersionChanged={() => {
                      void workspace.refreshCapabilities?.().catch(() => {});
                    }}
                    restartUnreachableCapMs={
                      hasManagedAppMarker()
                        ? MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS
                        : undefined
                    }
                    portalContainer={updateSlot}
                  />
                )}
                {footerItems.has('localFiles') &&
                  isPageOriginDaemon(workspace.baseUrl) && (
                    <LocalFilesControl
                      triggerClassName={styles.moreLocalFiles}
                      workspaces={workspaces}
                      portalContainer={localFilesSlot}
                      menuItem
                      showChevron={!phoneNav}
                    />
                  )}
                {footerItems.has('desktopRelay') &&
                  isPageOriginDaemon(workspace.baseUrl) && (
                    <DesktopRelayControl
                      triggerClassName={styles.moreLocalFiles}
                      workspaces={workspaces}
                      portalContainer={desktopRelaySlot}
                      menuItem
                      showChevron={!phoneNav}
                      showWhenIdle={Boolean(
                        footerOptions?.items?.includes('desktopRelay') ||
                          workspace.capabilities?.features?.includes(
                            'client_mcp_over_ws',
                          ),
                      )}
                    />
                  )}
              </>
            }
            collapseControl={collapseControl}
          />
        )}
        <SidebarSessionSurface
          collapsed={homePreviewAvailable}
          label={t('sidebar.home')}
          width={sidebarWidth - SIDEBAR_RAIL_WIDTH}
          open={homePreviewOpen}
          onOpenChange={setHomePreviewOpen}
          isCloseBlocked={isCollapsedCloseBlocked}
          onPendingGroupClose={invalidateGroupCatalogRequests}
          home={{
            anchor: homeTriggerRef,
            hidden: homeHidden,
            section: liveView ? 'live' : channelView ? 'channels' : 'home',
            actionSheet: useActionSheet,
          }}
        >
          {sectionView && (
            <>
              <div className={styles.sectionHeader}>
                {navigationTrigger}
                {t(liveView ? 'sidebar.live' : 'sidebar.channels')}
                {(channelView && searchEnabled && shouldRenderBrand) ||
                phoneDrawerClose ? (
                  <div className={styles.topRowActions}>
                    {channelView &&
                      searchEnabled &&
                      shouldRenderBrand &&
                      renderSearchToggle(styles.searchToggle)}
                    {phoneDrawerClose}
                  </div>
                ) : null}
              </div>
            </>
          )}
          {liveView &&
            !homeHidden &&
            (mobileOpen || (containerWidth ?? window.innerWidth) > 760) && (
              <div
                ref={onLiveVoiceSlotChange}
                className="mb-2"
                data-live-voice-slot
              />
            )}
          {!sectionView && shouldRenderBrand && (
            <SidebarHeader
              leading={navigationTrigger}
              brandingRender={branding?.render}
              theme={theme}
              showBrandName={railLayout || !collapsed || Boolean(mobileOpen)}
              actions={
                <>
                  {activityEnabled && (
                    <button
                      type="button"
                      className={cx(
                        'relative rounded-lg p-2 hover:bg-accent',
                        styles.activityToggle,
                      )}
                      aria-label={t(
                        activityOpen ? 'activity.close' : 'activity.open',
                      )}
                      title={`${t(activityOpen ? 'activity.close' : 'activity.open')} (⌥⌘U / Ctrl+Alt+U)`}
                      aria-pressed={activityOpen}
                      onClick={toggleActivity}
                    >
                      <BellIcon size={18} strokeWidth={1.5} />
                      {(activityOpen || activityDateMode
                        ? activityEntries.some(
                            (entry) =>
                              isActivityEligible(entry, activityPreferences) &&
                              activityNeedsAttention(entry),
                          )
                        : priority.hasLoadedSidebarActivityAttention({
                            sessions: primaryFirstPageSessions,
                            secondaryActiveSnapshots,
                            visibleSince: attentionVisibleSinceRef.current,
                            attentionFallbackSessions: (
                              activity.attentionFallbackSessions ?? []
                            ).concat(
                              primaryPinnedSessions,
                              secondaryPinnedSessions,
                            ),
                            allowedWorkspaceCwds: liveStateWorkspaceCwdSet,
                            preferences: activityPreferences,
                            completedUnreadIds,
                            getIdentityForSession,
                            isCurrentSession,
                          })) && (
                        <span
                          className="absolute end-1 top-1 size-1.5 rounded-full bg-primary"
                          data-activity-attention
                        />
                      )}
                    </button>
                  )}
                  {topRowSearchVisible &&
                    renderSearchToggle(styles.searchToggle)}
                  <WebShellSidebarTopRowCollapse {...topRowCollapse} />
                  {phoneDrawerClose}
                </>
              }
            />
          )}
          {!sectionView && !railLayout && branding === false && (
            <WebShellSidebarTopRowCollapse {...topRowCollapse} standaloneRow />
          )}
          {!sectionView &&
            !selectionMode &&
            sidebarResources.hasStrips &&
            !showDock &&
            (!homeHidden || homePreviewOpen) &&
            renderHealthStrips()}
          {!sectionView &&
            (selectionMode ||
              primaryNavItems.has('newTask') ||
              (displayMenuEnabled &&
                hideProjectHeader &&
                sessionActionControlsVisible)) && (
              <div
                className={cx(
                  styles.newTaskNav,
                  bodyScrolled && styles.newTaskNavScrolled,
                )}
              >
                {selectionMode ? (
                  <div className={styles.selectionHeader}>
                    <span role="status">
                      {t('sidebar.selectedSessions', {
                        count: selectedSessions.size,
                      })}
                    </span>
                    <button
                      type="button"
                      className={styles.projectsHeaderAction}
                      aria-label={t('sidebar.exitSelection')}
                      disabled={bulkWorking}
                      onClick={exitSelection}
                    >
                      <XIcon size={18} />
                    </button>
                  </div>
                ) : primaryNavItems.has('newTask') ? (
                  <SidebarNewTaskButton
                    label={primaryNavOptions?.newTaskLabel}
                    icon={primaryNavOptions?.newTaskIcon}
                    showLabel={railLayout || !collapsed}
                    disabled={newSessionDisabled}
                    onClick={() => handleNewSession()}
                  />
                ) : null}
                {sessionActionControlsVisible && (
                  <div className="ms-auto flex shrink-0 items-center gap-1">
                    {displayMenuEnabled && hideProjectHeader && (
                      <SessionSortMenu
                        detailed={detailed}
                        onDetailedChange={changeDetailed}
                        {...workingFold.menuProps}
                        value={sessionSort}
                        onChange={changeSessionSort}
                        workspaceValue={workspaceFilter}
                        onWorkspaceChange={changeWorkspaceFilter}
                        groupValue={sessionGroupBy}
                        onGroupChange={changeSessionGroupBy}
                        groupEnabled={activityDateGroupingSupported}
                        workspaces={sidebarWorkspaces}
                        managedWorkspaces={managedOptions}
                        managedSourcePresent={dualSource}
                        workspaceOrder={workspaceOrder}
                        workspaceSlots={workspaceSlots}
                        managedWorkspaceOrder={managedOrder?.order}
                        sortEnabled={sessionSortSupported}
                        recencyEnabled={recencySortSupported}
                        createdAtEnabled={createdAtEnabled}
                        questionEnabled={questionSortSupported}
                        touchFriendly={isTouchActions}
                        triggerClassName={sessionActionButtonClassName}
                      />
                    )}
                    {(selectionMode || primaryNavItems.has('newTask')) && (
                      <button
                        className={cx(
                          sessionActionButtonClassName,
                          styles.activityToggle,
                        )}
                        type="button"
                        title={t('sidebar.selectSessions')}
                        aria-label={t('sidebar.selectSessions')}
                        aria-pressed={selectionMode}
                        disabled={bulkWorking}
                        onClick={() => {
                          if (selectionMode) exitSelection();
                          else setSelectionMode(true);
                        }}
                      >
                        <ListChecksIcon size={18} strokeWidth={1.5} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          <div
            ref={setSidebarBody}
            className={styles.body}
            data-web-shell-sidebar-body
            onScroll={(event) =>
              setBodyScrolled(event.currentTarget.scrollTop > 0)
            }
          >
            {!railLayout && primaryNavigation}
            {railLayout && !sectionView && primaryNavOptions?.render?.()}
            {/* Workspace navigation is daemon-scoped rather than a control on
              the active session, so it stays available in a projectless chat
              instead of stranding the user with no way back to a workspace.
              The affordances inside it that open a project panel or dialog
              stay gated on projectFeaturesEnabled below. */}
            <SidebarSessionSurface
              collapsed={!railLayout && collapsed}
              label={t(
                sessionContent === undefined
                  ? 'sidebar.project'
                  : 'managed.sessions',
              )}
              status={
                sessionContent === undefined
                  ? collapsedSessionStatus
                  : undefined
              }
              statusLabel={
                sessionContent === undefined
                  ? collapsedSessionStatusLabel
                  : undefined
              }
              width={sidebarWidth}
              open={collapsedSessionsOpen}
              onOpenChange={setCollapsedSessionsOpen}
              content={
                activityOpen && activityEnabled ? (
                  <ActivityView
                    key={activityScope}
                    operations={activityOperations}
                    entries={activityEntries}
                    loading={activity.loading}
                    unavailable={activity.unavailable || !daemonAvailable}
                    hasMore={activity.hasMore}
                    onLoadMore={() => undefined}
                    onRetry={activity.retry}
                    renderSession={(entry, preview) =>
                      renderSessionRow(entry.session, {
                        searchSnippet: preview ?? '',
                      })
                    }
                    onMarkRead={markActivityRead}
                    onArchive={activity.archive}
                    onUndo={activity.undo}
                    loadPreview={activity.loadPreview}
                    pinnedExpanded={pinnedExpanded}
                    onPinnedExpandedChange={setPinnedExpanded}
                    canArchive={
                      sessionArchiveEnabled && sessionActionItems.has('archive')
                    }
                  />
                ) : searchOpen && sessionContent !== undefined ? null : (
                  sessionContent
                )
              }
              header={sessionHeader}
              actionQueue={actionQueue}
              isCloseBlocked={isCollapsedCloseBlocked}
              onPendingGroupClose={invalidateGroupCatalogRequests}
            >
              {!channelNavigationEnabled &&
                !liveView &&
                showSessionSourceSwitch &&
                sourceMetadataEnabled && (
                  <Tabs
                    className="px-2 pb-2"
                    value={sessionSource}
                    onValueChange={(value) =>
                      setSessionSource(value as SidebarSessionSource)
                    }
                  >
                    <TabsList
                      className="w-full"
                      aria-label={t('sidebar.sessionSource')}
                    >
                      <TabsTrigger value="default" className="min-w-0">
                        <ListTodoIcon />
                        <span className="min-w-0 truncate">
                          {t('sidebar.sessionSource.tasks')}
                        </span>
                      </TabsTrigger>
                      <TabsTrigger value="channel" className="min-w-0">
                        <MessageCircleIcon />
                        <span className="min-w-0 truncate">
                          {t('sidebar.sessionSource.channels')}
                        </span>
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                )}
              {liveView &&
                connection.capabilities &&
                !livePresence &&
                liveWorkspaces.length === 0 && (
                  <Empty className="gap-2 py-8">
                    <EmptyMedia className="mb-0 text-muted-foreground/40">
                      <InboxIcon size={40} strokeWidth={1} aria-hidden="true" />
                    </EmptyMedia>
                    <EmptyDescription className="text-xs">
                      {t('sidebar.noSessions')}
                    </EmptyDescription>
                  </Empty>
                )}
              {!recentOnly &&
                !channelView &&
                (!liveNavigationEnabled || liveView) &&
                showLive &&
                workspaceFilter === 'all' &&
                livePresence &&
                liveWorkspaces.length === 0 && (
                  <div
                    className={styles.livePendingWorkspace}
                    data-live-pending-workspace
                  >
                    {!liveView && (
                      <div className={styles.livePendingHeader}>
                        <AudioLinesIcon
                          size={16}
                          strokeWidth={1.2}
                          aria-hidden="true"
                        />
                        <span>{t('sidebar.live')}</span>
                      </div>
                    )}
                    {livePendingRow}
                  </div>
                )}
              {!recentOnly &&
                !channelView &&
                (!liveNavigationEnabled || liveView) &&
                liveWorkspaces.map((ws) => (
                  <WorkspaceSection
                    sortBy={requestSort}
                    groupByParent={groupByParent}
                    key={ws.id}
                    workspace={ws}
                    hideHeader={liveView}
                    expanded={liveView ? true : undefined}
                    renderHeader={(expanded) => (
                      <span className={styles.liveWorkspaceHeader}>
                        <AudioLinesIcon
                          size={16}
                          strokeWidth={1.2}
                          aria-hidden="true"
                        />
                        <span>{t('sidebar.live')}</span>
                        <IconChevron expanded={expanded} />
                      </span>
                    )}
                    client={workspace.client}
                    activeSessionId={activeSessionIdFor(ws.cwd)}
                    isSessionUnread={isSessionUnread}
                    editingSessionId={editingSessionIdForSections}
                    editingSessionWorkspaceCwd={
                      editingSessionWorkspaceCwdForSections
                    }
                    untitledSessionLabel={t('sidebar.untitledSession')}
                    pendingSession={
                      livePresence &&
                      (!livePresence.coordinator ||
                        livePresence.coordinator.workspaceCwd === ws.cwd)
                        ? {
                            key: livePresence.callId ?? 'connecting',
                            sessionId: livePresence.coordinator?.sessionId,
                            sourceId: livePresence.callId
                              ? `realtime_voice:${livePresence.callId}`
                              : undefined,
                            node: livePendingRow,
                          }
                        : undefined
                    }
                    reloadToken={workspaceSessionsReloadToken}
                    untrustedLabel={t('sidebar.workspaceUntrusted')}
                    readOnlyLabel={t('sidebar.workspaceReadOnly')}
                    trustToOpenLabel={t('sidebar.workspaceTrustToOpen')}
                    noSessionsLabel={t('sidebar.noSessions')}
                    loadErrorLabel={t('sidebar.loadFailed')}
                    organizationEnabled={false}
                    sessionCatalogRequestsEnabled={
                      sessionCatalogRequestsEnabled
                    }
                    sessionLiveStateEnabled={
                      workspaceSessionLiveStateEnabled &&
                      liveStateWorkspaceCwdSet.has(ws.cwd)
                    }
                    sourceType={sourceMetadataEnabled ? 'default' : undefined}
                    channelGroupingEnabled={false}
                    ungroupedLabel={t('sidebar.groupUngrouped')}
                    mapSession={applyOptimisticPin}
                    autoExpandKey={
                      livePresence &&
                      (!livePresence.coordinator ||
                        livePresence.coordinator.workspaceCwd === ws.cwd)
                        ? `live:${livePresence.callId ?? 'connecting'}`
                        : autoExpandWorkspace?.id === ws.id
                          ? autoExpandWorkspace.key
                          : undefined
                    }
                    forceAutoExpand={Boolean(livePresence)}
                    renderSession={(session, options) =>
                      renderSessionRow(
                        { ...session, workspaceCwd: ws.cwd },
                        options,
                      )
                    }
                    showSessionDetails={sessionActionItems.has('details')}
                    isTouchActions={isTouchActions}
                    onGroupMenuOpenChange={handleSessionMenuOpenChange}
                  />
                ))}
              {pinnedSectionVisible && (
                <>
                  <SidebarSectionHeader
                    label={t('sidebar.pinnedSessions')}
                    expanded={pinnedExpanded}
                    onToggle={() => setPinnedExpanded((expanded) => !expanded)}
                  />
                  {pinnedExpanded && (
                    <div
                      className={styles.pinnedSessionList}
                      data-web-shell-pinned-list
                    >
                      {pinnedSessions.map((session) =>
                        renderSessionRow(session, {
                          stack: isPrimaryStackSession(session)
                            ? sessionTree.stacks.get(session.sessionId)
                            : undefined,
                        }),
                      )}
                    </div>
                  )}
                </>
              )}
              {!liveView && !hideProjectHeader && (
                <div
                  className={styles.projectsHeader}
                  data-session-view-header=""
                  data-has-actions="true"
                >
                  {recentOnly ? (
                    <span className="min-w-0 truncate text-sm font-medium">
                      {t(
                        sessionView === 'visited'
                          ? 'sidebar.recentlyVisited'
                          : 'sidebar.recentActivity',
                      )}
                    </span>
                  ) : activityDateMode ? (
                    <span
                      className={styles.projectsHeaderToggle}
                      style={{ cursor: 'default' }}
                    >
                      {t('sidebar.recentConversations')}
                    </span>
                  ) : (
                    <button
                      className={styles.projectsHeaderToggle}
                      type="button"
                      aria-expanded={projectsExpanded}
                      onClick={() => {
                        const nextExpanded = !projectsExpanded;
                        writeWorkspaceExpanded('projects', nextExpanded);
                        setProjectsExpanded(nextExpanded);
                      }}
                    >
                      <span>{t('sidebar.project')}</span>
                      {workspaceOverviewEnabled &&
                        managedWorkspaces === undefined &&
                        projectWorkspaces.length > 1 && (
                          <span
                            className={styles.projectsHeaderCount}
                            aria-label={t('sidebar.workspaceCount', {
                              count: projectWorkspaces.length,
                            })}
                            title={t('sidebar.workspaceCount', {
                              count: projectWorkspaces.length,
                            })}
                          >
                            {projectWorkspaces.length}
                          </span>
                        )}
                      <IconChevron expanded={projectsExpanded} />
                    </button>
                  )}
                  <div className={styles.projectsHeaderActions}>
                    {!sectionView &&
                      displayMenuEnabled &&
                      sessionContent === undefined && (
                        <SessionSortMenu
                          view={sessionView}
                          onViewChange={
                            canChooseView &&
                            !editingSessionIdentity &&
                            !selectionMode
                              ? (value) => setView({ host: sortHost, value })
                              : undefined
                          }
                          detailed={detailed}
                          onDetailedChange={changeDetailed}
                          {...workingFold.menuProps}
                          value={sessionSort}
                          onChange={changeSessionSort}
                          workspaceValue={workspaceFilter}
                          onWorkspaceChange={changeWorkspaceFilter}
                          groupValue={sessionGroupBy}
                          onGroupChange={changeSessionGroupBy}
                          groupEnabled={activityDateGroupingSupported}
                          workspaces={sidebarWorkspaces}
                          managedWorkspaces={managedOptions}
                          managedSourcePresent={dualSource}
                          workspaceOrder={workspaceOrder}
                          workspaceSlots={workspaceSlots}
                          managedWorkspaceOrder={managedOrder?.order}
                          sortEnabled={sessionSortSupported}
                          recencyEnabled={recencySortSupported}
                          createdAtEnabled={createdAtEnabled}
                          questionEnabled={questionSortSupported}
                          touchFriendly={isTouchActions}
                          triggerClassName={styles.projectsHeaderAction}
                        />
                      )}
                    {!activityDateMode &&
                      !recentOnly &&
                      managedWorkspaces === undefined &&
                      projectWorkspaces.length > 0 && (
                        <button
                          className={styles.projectsHeaderAction}
                          type="button"
                          title={t(
                            anyWorkspaceExpanded
                              ? 'sidebar.collapseAllWorkspaces'
                              : 'sidebar.expandAllWorkspaces',
                          )}
                          aria-label={t(
                            anyWorkspaceExpanded
                              ? 'sidebar.collapseAllWorkspaces'
                              : 'sidebar.expandAllWorkspaces',
                          )}
                          onClick={toggleAllWorkspaces}
                        >
                          {anyWorkspaceExpanded ? (
                            <ListChevronsDownUpIcon />
                          ) : (
                            <ListChevronsUpDownIcon />
                          )}
                        </button>
                      )}
                    {!channelView &&
                      !lockedWorkspaceCwd &&
                      onOpenWorkspacesOverview && (
                        <button
                          className={styles.projectsHeaderAction}
                          type="button"
                          data-testid="manage-workspaces"
                          title={t('sidebar.manageWorkspaces')}
                          aria-label={t('sidebar.manageWorkspaces')}
                          onClick={onOpenWorkspacesOverview}
                        >
                          <FolderKanbanIcon />
                        </button>
                      )}
                    {searchEnabled &&
                      searchInProjectHeader &&
                      renderSearchToggle(styles.projectsHeaderAction)}
                    {!channelView &&
                      !lockedWorkspaceCwd &&
                      !newWorkspaceLabeled &&
                      onOpenAddWorkspace && (
                        <button
                          className={styles.projectsHeaderAction}
                          type="button"
                          title={t('sidebar.addWorkspace')}
                          data-add-workspace-trigger="true"
                          aria-label={t('sidebar.addWorkspace')}
                          onClick={onOpenAddWorkspace}
                        >
                          <PlusIcon />
                        </button>
                      )}
                  </div>
                  {!channelView &&
                    !lockedWorkspaceCwd &&
                    newWorkspaceLabeled &&
                    onOpenAddWorkspace && (
                      <button
                        className={styles.projectsHeaderNewWorkspace}
                        type="button"
                        title={t('sidebar.newWorkspace')}
                        data-add-workspace-trigger="true"
                        aria-label={t('sidebar.newWorkspace')}
                        onClick={onOpenAddWorkspace}
                      >
                        <PlusIcon />
                        <span>{t('sidebar.newWorkspace')}</span>
                      </button>
                    )}
                </div>
              )}
              <div
                ref={workspaceListRef}
                className="flex flex-col"
                hidden={
                  recentOnly ||
                  liveView ||
                  (!projectsExpanded && !activityDateMode)
                }
              >
                {/* Multi-daemon (#13727): the connected host occupies its
                    fixed origin rank instead of floating to the top, so a
                    focused switch keeps every host in place. The wrapper
                    carries its order; the group entities below come from
                    OtherHostProjects' own per-origin ranks — still reading
                    in DOM order for a11y, the flex order governs paint. */}
                <div
                  className="flex flex-col"
                  style={
                    rankedHostOrigins.length > 1
                      ? { order: rankOfHost(focusedHostOrigin) }
                      : undefined
                  }
                >
                  {!hideProjectHeader && <WorkspaceHostHeading />}
                  <div className={styles.workspacePicker}>
                    <div className={styles.workspaceList}>
                      {activityDateMode && (
                        <ActivityDateSessions
                          key={activityOperationScope}
                          entries={activityDateEntries}
                          sortBy={sessionSort}
                          loading={activity.loading}
                          unavailable={activity.unavailable || !daemonAvailable}
                          hasMore={activity.hasMore}
                          onRetry={activity.retry}
                          editingSessionIdentity={editingSessionIdentity}
                          sessionIdentity={getIdentityForSession}
                          {...workingFold.activityDateProps}
                          renderSession={(entry) =>
                            renderSessionRow(entry.session)
                          }
                        />
                      )}
                      {renderWorkspaceRows((ws, rowKey, dropPosition) => (
                        <div
                          key={`local:${ws.cwd}`}
                          data-sidebar-workspace={ws.cwd}
                          className={cx(
                            dropPosition === 'after' &&
                              styles.workspaceDropAfter,
                            dropPosition === 'before' &&
                              styles.workspaceDropBefore,
                          )}
                          {...workspaceDrag.getDropTargetProps(rowKey)}
                        >
                          <WorkspaceSection
                            sortBy={requestSort}
                            groupByParent={groupByParent}
                            activeSessionId={activeSessionIdFor(ws.cwd)}
                            isSessionUnread={isSessionUnread}
                            workspace={ws}
                            expansionRequest={
                              workspaceExpansionRequest?.scope ===
                              workspaceOrderScope
                                ? workspaceExpansionRequest
                                : undefined
                            }
                            temporarilyCollapsed={workspaceDrag.isDragging}
                            sessionDropProps={
                              !selectionMode && !moveSubmitting
                                ? workspaceDropProps(ws.cwd)
                                : undefined
                            }
                            dragHandleProps={
                              allowLocal
                                ? workspaceDrag.getDragHandleProps(rowKey)
                                : undefined
                            }
                            executionLabel={
                              managedWorkspaces !== undefined
                                ? t('managed.localMode')
                                : undefined
                            }
                            remote={!isPageOriginDaemon(workspace.baseUrl)}
                            renderHeader={
                              lockedWorkspaceCwd &&
                              lockedWorkspaceOptions?.render
                                ? (expanded) =>
                                    lockedWorkspaceOptions.render?.(ws, {
                                      expanded,
                                    })
                                : undefined
                            }
                            client={workspace.client}
                            editingSessionId={editingSessionIdForSections}
                            editingSessionWorkspaceCwd={
                              editingSessionWorkspaceCwdForSections
                            }
                            untitledSessionLabel={t('sidebar.untitledSession')}
                            reloadToken={workspaceSessionsReloadToken}
                            untrustedLabel={t('sidebar.workspaceUntrusted')}
                            readOnlyLabel={t('sidebar.workspaceReadOnly')}
                            trustToOpenLabel={t('sidebar.workspaceTrustToOpen')}
                            noSessionsLabel={t('sidebar.noSessions')}
                            loadErrorLabel={t('sidebar.loadFailed')}
                            organizationEnabled={organizationEnabled}
                            sessionCatalogRequestsEnabled={
                              sessionCatalogRequestsEnabled
                            }
                            sessionGroupCatalog={
                              workspaceSessionLiveStateEnabled &&
                              liveStateWorkspaceCwdSet.has(ws.cwd)
                                ? liveStateGroupCatalogs.get(ws.cwd)
                                : undefined
                            }
                            sessionLiveStateEnabled={
                              workspaceSessionLiveStateEnabled &&
                              liveStateWorkspaceCwdSet.has(ws.cwd)
                            }
                            sourceType={selectedSessionSource}
                            channelGroupingEnabled={channelGroupingEnabled}
                            ungroupedLabel={t('sidebar.groupUngrouped')}
                            onRenameGroup={
                              canOrganizeWorkspace(ws.cwd)
                                ? handleRenameGroup
                                : undefined
                            }
                            onDeleteGroup={
                              canOrganizeWorkspace(ws.cwd)
                                ? handleDeleteGroup
                                : undefined
                            }
                            renameGroupLabel={t('sidebar.groupRename')}
                            deleteGroupLabel={t('sidebar.groupDelete')}
                            groupActionsDisabled={groupBusy}
                            excludePinned={selectedSessionSource !== 'channel'}
                            mapSession={applyOptimisticPin}
                            isPinnedSectionMember={isPinnedSectionMember}
                            onOpenGitDiff={
                              projectFeaturesEnabled ? onOpenGitDiff : undefined
                            }
                            onOpenCommit={
                              projectFeaturesEnabled ? onOpenCommit : undefined
                            }
                            onOpenGitPrs={workspaceGitPrs}
                            onOpenGitWorktrees={workspaceGitWorktrees}
                            expanded={ws.primary ? projectExpanded : undefined}
                            autoExpandKey={
                              autoExpandWorkspace?.id === ws.id
                                ? autoExpandWorkspace?.key
                                : undefined
                            }
                            onExpandedChange={
                              ws.primary
                                ? (expanded) => {
                                    writeWorkspaceExpanded(
                                      primaryWorkspaceExpansionId,
                                      expanded,
                                    );
                                    writeWorkspaceExpanded(ws.id, expanded);
                                    setProjectExpanded(expanded);
                                  }
                                : (expanded) => {
                                    setSecondaryWorkspaceExpanded(
                                      (current) => ({
                                        ...current,
                                        [ws.id]: expanded,
                                      }),
                                    );
                                  }
                            }
                            creations={creations}
                            detailed={detailed}
                            renderSessions={!ws.primary}
                            renderSession={(session, renderOptions) =>
                              renderSessionRow(
                                {
                                  ...session,
                                  workspaceCwd: ws.cwd,
                                },
                                {
                                  ...renderOptions,
                                  // Pinned members also render in the
                                  // sidebar-level Pinned section; while that
                                  // section is expanded its row hosts the
                                  // rename form, so this duplicate row must
                                  // not mount a second autofocused input.
                                  // Channel mode has no Pinned section, so
                                  // the workspace row is the only copy and
                                  // must stay editable. The suppression also
                                  // requires the Pinned section to actually
                                  // carry the member: `pinnedSessions` merges
                                  // only the pinned catalog pages and the
                                  // primary sessions page, never this
                                  // workspace's own page, so before the
                                  // pinned page settles (or while it errors)
                                  // this row is the only copy and must host
                                  // the form itself.
                                  renameFormDisabled:
                                    selectedSessionSource !== 'channel' &&
                                    Boolean(session.isPinned) &&
                                    pinnedExpanded &&
                                    pinnedSessions.some(
                                      (candidate) =>
                                        getIdentityForSession(candidate) ===
                                        getIdentityForSession(session),
                                    ),
                                },
                              )
                            }
                            showSessionDetails={sessionActionItems.has(
                              'details',
                            )}
                            foldWorking={workingFold.foldWorking}
                            isTouchActions={isTouchActions}
                            onGroupMenuOpenChange={handleSessionMenuOpenChange}
                            overviewEnabled={
                              !channelView && workspaceOverviewEnabled
                            }
                            overviewMenuOpen={openWorkspaceMenuId === ws.id}
                            overviewItems={workspaceOverviewItems}
                            onOpenOverviewItem={
                              projectFeaturesEnabled &&
                              isAbsolutePath(ws.cwd) &&
                              !ws.ssh &&
                              onOpenWorkspaceManagement
                                ? (item, cwd) => {
                                    if (ws.trusted || item === 'hooks') {
                                      onOpenWorkspaceManagement(item, cwd);
                                    }
                                  }
                                : undefined
                            }
                            manageableOverviewItems={(() => {
                              const items = new Set<WorkspaceOverviewItem>(
                                ws.trusted
                                  ? ['mcp', 'extensions', 'context', 'hooks']
                                  : ['hooks'],
                              );
                              if (!ws.trusted) return items;
                              if (ws.primary || workspaceSplitSkillsEnabled) {
                                items.add('skills');
                              }
                              if (ws.primary || channelManagementEnabled) {
                                items.add('channels');
                              }
                              return items;
                            })()}
                            onOpenPathLocally={
                              localOpenEnabled
                                ? openWorkspaceFolderLocally
                                : undefined
                            }
                            onOpenTerminalLocally={
                              localTerminalEnabled
                                ? openWorkspaceTerminalLocally
                                : undefined
                            }
                            gitBranchWanted={
                              !sectionView &&
                              !lockedWorkspaceCwd &&
                              !overloadPaused &&
                              (Boolean(onNewWorktreeSession) ||
                                Boolean(workspaceGitWorktrees) ||
                                isTouchActions)
                            }
                            sessionStats={
                              ws.primary
                                ? (primarySessionStats ?? null)
                                : undefined
                            }
                            // A locked sidebar with a custom header renders no
                            // action area, so wire nothing: the section then
                            // skips the git poll that only feeds these actions.
                            headerActions={
                              channelView ||
                              (lockedWorkspaceCwd &&
                                lockedWorkspaceOptions?.render)
                                ? undefined
                                : (
                                    visible,
                                    { overview, gitBranch, gitStatus },
                                  ) => {
                                    const wsCwd = ws.cwd;
                                    const realPath = isAbsolutePath(ws.cwd);
                                    const removalAction =
                                      resolveWorkspaceRemovalMenuAction(
                                        ws,
                                        !lockedWorkspaceCwd &&
                                          workspaceRemovalEnabled,
                                        () => workspaceRemoval.request(ws),
                                        t,
                                      );
                                    const canRemove = Boolean(
                                      removalAction.remove,
                                    );
                                    const canTrust =
                                      !lockedWorkspaceCwd &&
                                      workspaceTrustGrantEnabled &&
                                      !ws.trusted &&
                                      realPath &&
                                      !ws.ssh;
                                    if (!ws.trusted && !canRemove && !canTrust)
                                      return null;
                                    // A display name persists only for registration-backed
                                    // rows; the daemon's bound (primary) workspace has no
                                    // registration id, so a rename there would live in
                                    // memory until the next restart. Trust is not required:
                                    // the name is registry metadata, not runtime access.
                                    const canRename =
                                      !lockedWorkspaceCwd &&
                                      workspaceRenameEnabled &&
                                      realPath &&
                                      !ws.primary;
                                    const canManage =
                                      projectFeaturesEnabled &&
                                      ws.trusted &&
                                      Boolean(onOpenWorkspaceManagement) &&
                                      (ws.primary || (realPath && !ws.ssh));
                                    const managementTargets =
                                      resolveWorkspaceManagementTargets(
                                        ws.primary,
                                        {
                                          splitSkillsEnabled:
                                            workspaceSplitSkillsEnabled,
                                          channelManagementEnabled,
                                        },
                                      );
                                    const workspaceIndex =
                                      reorderRanks.get(rowKey) ?? -1;
                                    const canMoveWorkspace =
                                      localMoveEnabled &&
                                      ws.trusted &&
                                      workspaceIndex >= 0;
                                    const menuActions: WorkspaceMenuActions = {
                                      importSessions: overloadPaused
                                        ? undefined
                                        : importAction(ws),
                                      ...(canTrust
                                        ? {
                                            trust: () =>
                                              workspaceTrustGrant.grantTrust(
                                                ws,
                                              ),
                                            trustPending:
                                              workspaceTrustGrant.trustPendingCwd !==
                                              null,
                                          }
                                        : {}),
                                      ...(canRename
                                        ? {
                                            rename: () =>
                                              requestWorkspaceRename(ws),
                                          }
                                        : {}),
                                      ...(realPath
                                        ? {
                                            copyPath: () =>
                                              copyWorkspacePath(ws),
                                          }
                                        : {}),
                                      ...(localOpenEnabled &&
                                      ws.trusted &&
                                      realPath &&
                                      !ws.ssh
                                        ? {
                                            openFolder: () => {
                                              void openWorkspaceFolderLocally(
                                                ws.cwd,
                                              ).catch(() => undefined);
                                            },
                                          }
                                        : {}),
                                      ...(localTerminalEnabled &&
                                      ws.trusted &&
                                      realPath &&
                                      !ws.ssh
                                        ? {
                                            openTerminal: () => {
                                              void openWorkspaceTerminalLocally(
                                                ws.cwd,
                                              ).catch(() => undefined);
                                            },
                                          }
                                        : {}),
                                      ...(ws.trusted && !overloadPaused
                                        ? {
                                            newSession: () =>
                                              handleNewSession(wsCwd),
                                          }
                                        : {}),
                                      // A worktree needs a git repository; without a
                                      // branch the composer never shows the armed
                                      // intent and the daemon rejects the session.
                                      ...(ws.trusted &&
                                      !ws.ssh &&
                                      !overloadPaused &&
                                      onNewWorktreeSession &&
                                      gitBranch
                                        ? {
                                            newWorktreeSession: () =>
                                              handleNewWorktreeSession(wsCwd),
                                          }
                                        : {}),
                                      ...(workspaceGitPrs &&
                                      ws.trusted &&
                                      realPath &&
                                      !ws.ssh
                                        ? {
                                            openPullRequests: () => {
                                              onMobileClose?.();
                                              workspaceGitPrs(ws.cwd);
                                            },
                                          }
                                        : {}),
                                      ...worktreesMenu(workspaceGitWorktrees, {
                                        workspace: ws,
                                        realPath,
                                        gitBranch,
                                        gitStatus,
                                        onMobileClose,
                                      }),
                                      ...(ws.trusted &&
                                      canOrganizeWorkspace(ws.cwd)
                                        ? {
                                            createGroup: () => {
                                              if (ws.primary) {
                                                handleCreateGroup();
                                              } else {
                                                handleCreateWorkspaceGroup(
                                                  ws.cwd,
                                                );
                                              }
                                            },
                                          }
                                        : {}),
                                      ...workspaceMoveActions(
                                        rowKey,
                                        canMoveWorkspace,
                                        workspaceIndex,
                                        reorderKeys.length,
                                        moveWorkspaceInList,
                                      ),
                                      ...(canManage
                                        ? {
                                            openManagement: (
                                              target: WorkspaceMenuManagementTarget,
                                            ) =>
                                              onOpenWorkspaceManagement?.(
                                                target,
                                                ws.cwd,
                                              ),
                                            managementTargets,
                                          }
                                        : {}),
                                      ...(ws.trusted && realPath
                                        ? {
                                            reload: () =>
                                              reloadWorkspaceRuntime(ws),
                                          }
                                        : {}),
                                      ...managedWorkspaceImport?.getMenuAction(
                                        ws,
                                      ),
                                      ...removalAction,
                                    };
                                    const effectiveMenuActions =
                                      lockedWorkspaceCwd
                                        ? {
                                            createGroup:
                                              menuActions.createGroup,
                                          }
                                        : menuActions;
                                    const showWorkspaceMenu =
                                      !lockedWorkspaceCwd ||
                                      Boolean(menuActions.createGroup);
                                    const collapseInlineNewTask =
                                      isTouchActions &&
                                      isUltraNarrowHost &&
                                      showWorkspaceMenu &&
                                      Boolean(effectiveMenuActions.newSession);
                                    const showInlineNewTask =
                                      ws.trusted && !collapseInlineNewTask;
                                    const touchGitSummary = gitStatus
                                      ? gitStatusPhrases(
                                          deriveStatus(gitStatus),
                                          t,
                                        ).join(' · ') ||
                                        (hasComputedTreeSummary(gitStatus)
                                          ? t('git.clean')
                                          : undefined)
                                      : undefined;
                                    return (
                                      <div
                                        className={
                                          styles.workspaceHeaderActions
                                        }
                                        data-workspace-actions=""
                                        style={
                                          isTouchActions
                                            ? undefined
                                            : {
                                                visibility:
                                                  visible ||
                                                  openWorkspaceMenuId === ws.id
                                                    ? 'visible'
                                                    : 'hidden',
                                              }
                                        }
                                      >
                                        {showInlineNewTask && (
                                          <button
                                            className={
                                              styles.workspaceHeaderAction
                                            }
                                            type="button"
                                            title={t('sidebar.newTask')}
                                            aria-label={`${t('sidebar.newTask')}: ${workspaceLabel(ws)}`}
                                            disabled={newSessionDisabled}
                                            onClick={(event) => {
                                              event.preventDefault();
                                              event.stopPropagation();
                                              handleNewSession(wsCwd);
                                            }}
                                          >
                                            <SquarePenIcon
                                              size={16}
                                              strokeWidth={1.2}
                                            />
                                          </button>
                                        )}
                                        {showWorkspaceMenu && (
                                          <WorkspaceMenu
                                            workspace={ws}
                                            actions={effectiveMenuActions}
                                            overview={overview}
                                            summary={
                                              isTouchActions
                                                ? {
                                                    path: ws.ssh
                                                      ? sshWorkspaceLabel(
                                                          ws.ssh,
                                                        )
                                                      : ws.cwd,
                                                    branch: gitBranch,
                                                    gitSummary: touchGitSummary,
                                                  }
                                                : undefined
                                            }
                                            touchFriendly={isTouchActions}
                                            disabled={
                                              (workspaceRemoval.submitting &&
                                                workspaceRemoval.candidate
                                                  ?.id === ws.id) ||
                                              (workspaceRenameSubmitting &&
                                                workspaceRenameCandidate?.id ===
                                                  ws.id)
                                            }
                                            triggerClassName={
                                              styles.workspaceHeaderAction
                                            }
                                            contentStyle={
                                              SESSION_MENU_PORTAL_STYLE
                                            }
                                            onOpenChange={(open) => {
                                              handleSessionMenuOpenChange(open);
                                              setOpenWorkspaceMenuId(
                                                (current) =>
                                                  open
                                                    ? ws.id
                                                    : current === ws.id
                                                      ? null
                                                      : current,
                                              );
                                            }}
                                            onPointerDownOutside={
                                              handleSessionMenuPointerDownOutside
                                            }
                                            onCloseAutoFocus={
                                              isTouchActions
                                                ? undefined
                                                : (event) => {
                                                    // Suppress desktop focus return so the details popover does not reopen 300ms later.
                                                    event.preventDefault();
                                                  }
                                            }
                                          />
                                        )}
                                      </div>
                                    );
                                  }
                            }
                            selectionToggle={
                              selectionMode &&
                              ws.trusted &&
                              !workspaceDrag.isDragging
                                ? {
                                    sessionsOverride: ws.primary
                                      ? projectExpanded
                                        ? primaryVisibleSessions
                                        : []
                                      : undefined,
                                    isSelectable: (session) =>
                                      isSessionSelectable(session) &&
                                      !busySessionIds.has(
                                        getIdentityForSession(session),
                                      ),
                                    isSelected: (session) =>
                                      selectedSessions.has(
                                        getIdentityForSession(session),
                                      ),
                                    onToggleAll: toggleWorkspaceSessions,
                                    disabled: bulkWorking,
                                    selectAllLabel: t('sidebar.selectAll'),
                                    deselectAllLabel: t('sidebar.deselectAll'),
                                    selectAllAriaLabel: t(
                                      'sidebar.selectAllInWorkspace',
                                      { name: workspaceLabel(ws) },
                                    ),
                                    deselectAllAriaLabel: t(
                                      'sidebar.deselectAllInWorkspace',
                                      { name: workspaceLabel(ws) },
                                    ),
                                  }
                                : undefined
                            }
                          />
                          {ws.primary && projectExpanded ? (
                            <SessionList
                              ref={primarySessionListRef}
                              scope={
                                workspaceDrag.isDragging
                                  ? null
                                  : `${selectedSessionSource}:${sessionSort}`
                              }
                              className={styles.workspaceSessionBody}
                              style={
                                workspaceDrag.isDragging
                                  ? { display: 'none' }
                                  : undefined
                              }
                            >
                              {pending}
                              {body}
                            </SessionList>
                          ) : null}
                        </div>
                      ))}
                      {managedHostBlock}
                    </div>
                  </div>
                </div>
                {!hideProjectHeader && workspaceFilter === 'all' && (
                  <OtherHostProjects
                    onOpenHostSession={onOpenHostSession}
                    rankOf={rankOfHost}
                    foldWorking={workingFold.foldWorking}
                  />
                )}
              </div>
              {showManagedHost &&
                managedWorkspaceImport &&
                !shouldHideManagedWorkspaces(workspaceFilter) && (
                  <ManagedWorkspaceImportButton
                    onOpen={managedWorkspaceImport.onOpenDialog}
                  />
                )}
              {!liveView &&
              standaloneSessionsVisible &&
              handleLoadStandaloneSession &&
              onStandaloneNotice ? (
                <StandaloneRecents
                  hideSessionGroup={recentOnly}
                  sortBy={requestSort}
                  archiveState="active"
                  foldWorking={workingFold.foldWorking}
                  currentSessionId={
                    connection.sessionContext?.kind === 'standalone'
                      ? connection.sessionId
                      : undefined
                  }
                  currentSessionReady={
                    connection.status === 'connected' &&
                    !connection.error &&
                    !connection.loadingTranscript &&
                    !connection.catchingUp
                  }
                  refreshKey={
                    standaloneRefreshKey + standaloneSessionsReloadToken
                  }
                  groupLabel={standaloneGroupLabel}
                  showCount={standaloneShowCount}
                  hideHeaderNewSessionAction={
                    standaloneGroupLabel !== undefined &&
                    primaryNavItems.has('newTask')
                  }
                  renderSession={(session, standalone) =>
                    renderSessionRow(session, {
                      isArchived: standalone.isArchived,
                      standalone,
                    })
                  }
                  onNewSession={
                    onNewStandaloneSession
                      ? () => {
                          let result: boolean | Promise<boolean> | undefined;
                          runNavigationWithGuard(() => {
                            result = onNewStandaloneSession();
                          });
                          return result ?? false;
                        }
                      : undefined
                  }
                  newSessionDisabled={newSessionDisabled}
                  onLoadSession={handleLoadStandaloneSession}
                  onRenameSession={(sessionId, displayName) =>
                    onSessionRenameConfirmed?.(
                      undefined,
                      sessionId,
                      displayName,
                    )
                  }
                  onMutated={handleStandaloneMutation}
                  onSessionIdsChange={setStandaloneSessionIds}
                  onSessionsChange={standaloneAttention.onStandalone}
                  onError={onError}
                  onNotice={onStandaloneNotice}
                  renderRecent={renderRecent}
                />
              ) : (
                renderRecent()
              )}
            </SidebarSessionSurface>
          </div>

          {selectionMode && selectedSessions.size > 0 && (
            <div className={styles.selectionCounts} aria-live="polite">
              {t('sidebar.delete')} {deletePreview.sessions.length} ·{' '}
              {t('sidebar.deleteSkipped')} {deletePreview.skipped.length}
            </div>
          )}
          {selectionMode && (
            <div className={styles.selectionActions}>
              <button
                type="button"
                title={t('sidebar.pin')}
                disabled={bulkWorking || pinnableSelected.length === 0}
                onClick={() => void runSelectionAction('pin')}
              >
                <PinIcon size={16} />
                <span>{t('sidebar.pin')}</span>
              </button>
              <button
                type="button"
                title={t('sidebar.archive')}
                disabled={bulkWorking || archivableSelected.length === 0}
                onClick={() => void runSelectionAction('archive')}
              >
                <ArchiveIcon size={16} />
                <span>{t('sidebar.archive')}</span>
              </button>
              {sessionMoveEnabled &&
                sessionActionItems.has('move') &&
                !lockedWorkspaceCwd && (
                  <button
                    type="button"
                    title={t('sidebar.moveToWorkspace')}
                    disabled={
                      bulkWorking ||
                      bulkMove.selection.movableSessions.length === 0 ||
                      bulkMove.selection.targets.length === 0
                    }
                    onClick={bulkMove.requestBulkMove}
                    data-web-shell-sidebar-bulk-move=""
                  >
                    <FolderSymlinkIcon size={16} />
                    <span>{t('sidebar.bulkMove')}</span>
                  </button>
                )}
              <button
                type="button"
                title={t('sidebar.delete')}
                className={styles.selectionDeleteAction}
                disabled={bulkWorking || deletePreview.sessions.length === 0}
                onClick={requestBulkDelete}
              >
                <Trash2Icon size={16} />
                <span>{t('sidebar.delete')}</span>
              </button>
            </div>
          )}
          {compactRail && waterline && (
            <div
              className={styles.sessionReadings}
              data-web-shell-unified-footer
              onFocus={({ target }) => {
                if (target.matches(':focus-visible')) {
                  target.scrollIntoView({
                    block: 'nearest',
                    inline: 'nearest',
                  });
                }
              }}
            >
              {waterline}
            </div>
          )}
          {railLayout &&
            (phoneNav || homePreviewOpen) &&
            footerOptions?.render && (
              <div className={styles.homeFooter}>{footerOptions.render()}</div>
            )}
        </SidebarSessionSurface>
        {!railLayout && footerContent}
      </SidebarShell>
      {archivedSection}
    </>
  );
  return (
    <SidebarHoverSuppressionContext.Provider
      value={
        Boolean(mobileOpen) ||
        sessionMenuOpen ||
        groupMenu !== null ||
        actionSheetTarget !== null ||
        detailsDialogTarget !== null
      }
    >
      {sidebarTree}
      {actionQueue &&
        actionQueue.view.filter !== 'all' &&
        standaloneSessionsSupported &&
        connection.sessionContext?.kind === 'standalone' && (
          <StandaloneQueueRefresh onTurnEnd={handleStandaloneMutation} />
        )}
    </SidebarHoverSuppressionContext.Provider>
  );
}

function StandaloneQueueRefresh({ onTurnEnd }: { onTurnEnd: () => void }) {
  const streamingState = useStreamingState();
  const previous = useRef(streamingState);
  useEffect(() => {
    if (previous.current !== 'idle' && streamingState === 'idle') onTurnEnd();
    previous.current = streamingState;
  }, [streamingState, onTurnEnd]);
  return null;
}
