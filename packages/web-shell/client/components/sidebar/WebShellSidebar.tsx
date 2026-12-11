import {
  SessionSortMenu,
  readSessionGroupBy,
  readSessionSort,
  resolveSessionSort,
  readWorkspaceFilter,
  writeSessionGroupBy,
  writeSessionSort,
  writeWorkspaceFilter,
  type SessionGroupBy,
  type SessionSort,
  type WorkspaceFilter,
} from './SessionSortMenu';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import {
  Fragment,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  useActions,
  useChannels,
  useConnection,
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
  type DaemonWorkspaceCapability,
  type SessionMetadataResult,
} from '@qwen-code/sdk/daemon';
import type { ManagedArchivedSessionsStatus } from '../managed/ManagedArchivedSessions';
import {
  HouseIcon,
  CheckIcon,
  ListChecksIcon,
  XIcon,
  BellIcon,
  InboxIcon,
  BlocksIcon,
  BotIcon,
  TargetIcon,
  WorkflowIcon,
  EllipsisIcon,
  FolderKanbanIcon,
  ActivityIcon,
  CalendarClockIcon,
  EyeIcon,
  GitPullRequestIcon,
  RotateCwIcon,
  WrenchIcon,
  ListChevronsDownUpIcon,
  ListChevronsUpDownIcon,
  Columns2Icon,
  LayoutGridIcon,
  LoaderCircleIcon,
  ListTodoIcon,
  MessageCircleIcon,
  EllipsisVerticalIcon,
  ArchiveIcon,
  DownloadIcon,
  FolderClosedIcon,
  FolderInputIcon,
  FolderSymlinkIcon,
  GitBranchIcon,
  PencilIcon,
  PinIcon,
  Trash2Icon,
  MoonIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  AudioLinesIcon,
  MessagesSquareIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  SunIcon,
} from 'lucide-react';
import type { DaemonDiskSpaceSnapshot } from '../../daemon/index.js';
import { hasActiveDiskAlert, SidebarHealthStrips } from './SidebarHealthStrips';
import { WebShellThemeId, type WebShellTheme } from '../../themeContext';
import { useBrand, useBrandName } from '../../brandContext';
import { useI18n } from '../../i18n';
import { useWebShellNavigation } from '../../navigation';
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from '../ui/popover';
import { formatDateTime } from '../../utils/formatDateTime';
import {
  BindSessionPrDialog,
  type BindSessionPrPayload,
} from '../dialogs/BindSessionPrDialog';
import { MoveSessionDialog } from '../dialogs/MoveSessionDialog';
import { DialogShell } from '../dialogs/DialogShell';
import { useWorkspaceRemoval } from '../workspaces/useWorkspaceRemoval';
import { useWorkspaceTrustGrant } from '../workspaces/use-workspace-trust-grant';
import {
  OtherHostProjects,
  WorkspaceHostHeading,
} from '../workspaces/WorkspaceHostProjects';
import { useFanoutOrigins } from '../../config/host-fanout';
import { WorkspaceRemovalDialog } from '../workspaces/WorkspaceRemovalDialog';
import { WorkspaceSection, isAbsolutePath } from './WorkspaceSection';
import {
  resolveSessionTreePreview,
  type SessionTreeRenderOptions,
} from './sessionTree';
import {
  SessionTreeToggleButton,
  buildSessionTreeSection,
  useParentSessionDetails,
  useSidebarSessionTree,
} from './SessionTreeControls';
import { WorkspaceMenu, type WorkspaceMenuActions } from './WorkspaceMenu';
import {
  moveWorkspace,
  orderWorkspaces,
  reorderWorkspace,
} from './workspaceOrder';
import { useWorkspaceOrder } from './useWorkspaceOrder';
import { WorkspaceRenameDialog } from './WorkspaceRenameDialog';
import {
  DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
  summarizeSessions,
  type WorkspaceManagementTarget,
  type WorkspaceMenuManagementTarget,
  type WorkspaceOverviewItem,
} from './workspaceOverviewModel';
import { writeClipboardText } from '../../utils/clipboard';
import { isDesktopShell } from '../../utils/externalOpen';
import {
  useSessionPrRefreshFactory,
  resolveSessionPrWorkspaceScope,
  type SessionPrWorkspaceScope,
} from './session-pr-refresh';
import { isLocalDaemon, isPageOriginDaemon } from '../../config/daemon';
import { sessionMatchesSource as matchesSessionSource } from './sessionSearch';
import { SessionSearchDialog } from './SessionSearchDialog';
import { useLivePresence } from '../../live/live-presence';
import { SessionPrBadge, orderSessionPrsForDisplay } from '../SessionPrBadge';
import {
  isAutofixWatchStateReady,
  useAutofixPrOptional,
} from '../autofixPr/AutofixPrContext';
import {
  nonEmptyCwd,
  resolveSessionAutofixPrAction,
  summarizeAutofixPrWatches,
} from '../../utils/autofixPrWatches';
import { hasVisibleGoal } from '../GoalStatusStrip';
import { SessionGoalMarker } from '../SessionGoalMarker';
import {
  hasWorkspaceExpansionPreference,
  migrateWorkspaceExpansionPreference,
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import { SessionGroupSection } from './SessionGroupSection';
import { SessionRenameEditor } from './SessionRenameEditor';
import { SidebarHoverSuppressionContext } from './sidebar-hover-suppression';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import { groupSessionsByChannelType } from './channelSessionGroups';
import {
  isPrimaryCollapsedSectionId,
  readCollapsedSessionSectionIds,
  replaceOwnedCollapsedSessionSectionIds,
} from './collapsedSessionSections';
import { measureSessionTitleScroll } from './sessionTitleScroll';
import {
  collectScheduledTaskSession,
  getScheduledTaskSessionGroup,
  type ScheduledTaskSessionSection,
} from './scheduled-task-session-groups';
import {
  partitionSessionsByColor,
  SESSION_GROUP_COLORS,
} from './sessionColorGroups';
import {
  SESSION_ARCHIVE_BATCH_SIZE,
  SESSION_LIST_PAGE_SIZE,
  SESSION_LIVE_STATE_BATCH_FEATURE,
  SESSION_ORGANIZATION_FEATURE,
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
  isWebShellSessionSource,
} from '../../constants/sessions';
import styles from './WebShellSidebar.module.css';
import { UpdateControl } from './UpdateControl';
import {
  useSessionCatalogController,
  useSessionCatalogPolling,
  useSessionCatalogQueries,
  useWebShellSessions,
} from '../../session-catalog/session-catalog-hooks';
import { type SessionCatalogQuery } from '../../session-catalog/session-catalog-store';
import {
  hasLiveWork,
  sessionBlocksDelete,
} from '../../session-catalog/session-live-work';
import { useWorkspaceSessionLiveState } from '../../session-catalog/workspace-session-live-state';
import { StandaloneRecents } from './StandaloneRecents';
import { RecentSessions } from './RecentSessions';
import { ActivityDateSessions } from './ActivityDateSessions';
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
  deriveStatus,
  gitStatusPhrases,
  hasComputedTreeSummary,
} from '../GitBranchIndicator';
import { useTouchSidebarActions } from './use-touch-sidebar-actions';
import { useLongPress } from './use-long-press';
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
import {
  ArchivedSessionsPanel,
  type ArchivedEmptyState,
  type ArchivedSortOption,
  type ArchivedTypeOption,
  type ArchivedWorkspaceGroup,
  type ArchivedWorkspaceOption,
} from './ArchivedSessionsPanel';
import {
  compareArchivedSessions,
  formatArchivedTimestamp,
  matchesArchivedSearch,
  readArchivedSessionSort,
  resolveArchivedSessionTimestamp,
  toServerArchivedSortBy,
  writeArchivedSessionSort,
  type ArchivedConversationType,
  type ArchivedSessionSort,
} from './archived-session-sort';

const SIDEBAR_WIDTH_STORAGE_KEY = 'qwen-code-web-shell-sidebar-width';
const SIDEBAR_DEFAULT_WIDTH = 300;
export const SIDEBAR_RAIL_WIDTH = 56;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_MAX_WIDTH_WINDOW_RATIO = 0.5;
const SIDEBAR_DOCKED_TABLET_MAX_CONTAINER_WIDTH = 1024;
const SIDEBAR_DOCKED_TABLET_WIDTH_RATIO = 0.38;
const SIDEBAR_DOCKED_TABLET_MIN_WIDTH = 310;
const SIDEBAR_FOOTER_COMPACT_WIDTH = 344;
const SIDEBAR_DRAG_VISUAL_MIN_WIDTH = 200;
const SIDEBAR_COLLAPSE_DRAG_THRESHOLD = 56;
const SIDEBAR_COLLAPSE_DRAG_WIDTH =
  SIDEBAR_DRAG_VISUAL_MIN_WIDTH - SIDEBAR_COLLAPSE_DRAG_THRESHOLD;
const ACTIVE_SESSION_POLL_INTERVAL_MS = 2000;
const IDLE_SESSION_POLL_INTERVAL_MS = 30_000;
const DIALOG_SESSION_LABEL_MAX_LENGTH = 96;
const RECENT_SESSION_SECTION_ID = 'recent';
const GROUP_MENU_WIDTH = 240;
const SESSION_MENU_PORTAL_STYLE: CSSProperties = {
  zIndex: 'calc(var(--web-shell-popover-z-index, 1000) + 1)',
};
const GROUP_MENU_MARGIN = 8;
const CUSTOM_GROUP_COLOR_OPTION = '__custom__';
const DEFAULT_CUSTOM_GROUP_COLOR: DaemonSessionGroupHexColor = '#416ef5';
type SidebarSessionSource = 'default' | 'channel';

function SelectableSessionRow({
  session,
  identity,
  checked,
  disabled,
  onToggle,
  onRefresh,
}: {
  session: DaemonSessionSummary;
  identity: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  onRefresh: (
    identity: string,
    state: Pick<
      DaemonSessionSummary,
      | 'isPinned'
      | 'hasActivePrompt'
      | 'activeWorkState'
      | 'hasRunningBackgroundTasks'
    >,
  ) => void;
}) {
  const { t } = useI18n();
  const {
    isPinned,
    hasActivePrompt,
    activeWorkState,
    hasRunningBackgroundTasks,
  } = session;
  useEffect(() => {
    onRefresh(identity, {
      isPinned,
      hasActivePrompt,
      activeWorkState,
      hasRunningBackgroundTasks,
    });
  }, [
    identity,
    isPinned,
    hasActivePrompt,
    activeWorkState,
    hasRunningBackgroundTasks,
    onRefresh,
  ]);
  const label = getSessionLabel(session);
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={t('sessionsOverview.selectSession', { name: label })}
      disabled={disabled}
      className={cx(
        styles.sessionRow,
        styles.selectionRow,
        checked && styles.selectionRowChecked,
      )}
      onClick={onToggle}
    >
      <span className={styles.selectionCircle} aria-hidden="true">
        {checked && <CheckIcon size={12} strokeWidth={2.5} />}
      </span>
      <span className={styles.sessionText} data-web-shell-session-title>
        <span className={styles.sessionTextInner}>{label}</span>
      </span>
      <span className={styles.sessionMetaSlot} aria-hidden="true" />
    </button>
  );
}

interface StandaloneSessionRowAdapter {
  active: boolean;
  busy: boolean;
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
  recent?: {
    isCurrent: boolean;
    isStandalone: boolean;
    onArchive: () => void;
  };
  workspaceLabel?: string;
  childSessionCount?: number;
  returnFocusEl?: HTMLElement | null;
}

interface SessionRowContainerProps extends HTMLAttributes<HTMLDivElement> {
  longPressEnabled: boolean;
  onLongPress?: (rowEl: HTMLElement) => void;
}

const SessionRowContainer = forwardRef<
  HTMLDivElement,
  SessionRowContainerProps
>(function SessionRowContainer(
  {
    longPressEnabled,
    onLongPress,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onClickCapture,
    onContextMenu,
    ...rest
  },
  ref,
) {
  const { pressing, handlers } = useLongPress({
    enabled: longPressEnabled && Boolean(onLongPress),
    onLongPress: (rowEl) => onLongPress?.(rowEl),
  });
  return (
    <div
      ref={ref}
      {...rest}
      data-pressing={pressing ? 'true' : undefined}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        handlers.onPointerDown(event);
      }}
      onPointerMove={(event) => {
        onPointerMove?.(event);
        handlers.onPointerMove(event);
      }}
      onPointerUp={(event) => {
        onPointerUp?.(event);
        handlers.onPointerUp(event);
      }}
      onPointerCancel={(event) => {
        onPointerCancel?.(event);
        handlers.onPointerCancel(event);
      }}
      onClickCapture={(event) => {
        handlers.onClickCapture(event);
        if (!event.defaultPrevented) onClickCapture?.(event);
      }}
      onContextMenu={(event) => {
        handlers.onContextMenu(event);
        if (!event.defaultPrevented) onContextMenu?.(event);
      }}
    />
  );
});

function isScheduledTaskSession(session: DaemonSessionSummary): boolean {
  return (
    session.sourceType === 'scheduled_task' ||
    getScheduledTaskSessionGroup(session) !== undefined
  );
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

export type WebShellSidebarFooterItem =
  | 'settings'
  | 'update'
  | 'version'
  | 'theme'
  | 'sessionsOverview'
  | 'workspacesOverview'
  | 'splitView'
  | 'daemonStatus'
  | 'localFiles'
  | 'desktopRelay'
  | 'collapse';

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
  /** Additional custom content rendered before the built-in footer items (left side). */
  render?: () => ReactNode;
}

export const DEFAULT_FOOTER_ITEMS: readonly WebShellSidebarFooterItem[] = [
  'settings',
  'update',
  'version',
  'theme',
  'sessionsOverview',
  'splitView',
  'daemonStatus',
  'localFiles',
  'desktopRelay',
  'collapse',
];

// The desktop shell always spawns its own loopback daemon, whose regular tools
// already reach the local disk and desktop, so neither bridge has anything to
// add there — and on WebKit webviews the local-files one could only ever render
// a dead entry. An explicit `footer.items` still wins, so both stay reachable.
export const DESKTOP_DEFAULT_FOOTER_ITEMS: readonly WebShellSidebarFooterItem[] =
  DEFAULT_FOOTER_ITEMS.filter(
    (item) => item !== 'localFiles' && item !== 'desktopRelay',
  );

export const DEFAULT_PRIMARY_NAV_ITEMS: readonly WebShellSidebarPrimaryNavItem[] =
  [
    'newTask',
    'agents',
    'plugins',
    'channels',
    'channelEvents',
    'live',
    'scheduledTasks',
    'prWatches',
    'workflows',
    'goals',
    'artifacts',
    'managed',
  ];

export type WebShellSidebarSessionActionItem =
  | 'details'
  | 'rename'
  | 'bindPr'
  | 'group'
  | 'export'
  | 'delete'
  | 'pin'
  | 'split'
  | 'archive'
  | 'move';

/** Subset of action items that have working inline (hover-button) handlers. */
export type WebShellSidebarSessionInlineActionItem =
  | 'pin'
  | 'rename'
  | 'export'
  | 'delete';

export interface WebShellSidebarSessionActionsOptions {
  /** Session action items to show. Defaults to all. */
  items?: readonly WebShellSidebarSessionActionItem[];
  /**
   * Which items appear as inline buttons on standard session rows (on hover).
   * Defaults to none so titles keep the available width. Coarse-pointer
   * devices always keep these actions in the dropdown instead.
   * archive stays in the dropdown so a stray click on the hover slot cannot
   * archive a session.
   * Only items that also pass their built-in visibility condition are rendered.
   * Only items with working inline handlers are accepted
   * (details/group/archive/split are dropdown-only).
   * Recent sessions use dedicated Pin and Archive buttons instead of this
   * layout; the items policy still controls whether those actions are enabled.
   * Archived rows use Export and Restore inline, independently of this option.
   */
  inlineItems?: readonly WebShellSidebarSessionInlineActionItem[];
}

export const DEFAULT_SESSION_ACTION_ITEMS: readonly WebShellSidebarSessionActionItem[] =
  [
    'details',
    'rename',
    'bindPr',
    'group',
    'export',
    'delete',
    'pin',
    'archive',
    'split',
    'move',
  ];

export const DEFAULT_INLINE_ACTION_ITEMS: readonly WebShellSidebarSessionInlineActionItem[] =
  [];

type GroupEditorMode = 'create' | 'edit';

type SessionSectionKind = 'color' | 'group' | 'scheduled-task' | 'recent';

interface SessionSection {
  id: string;
  kind: SessionSectionKind;
  label: string;
  countLabel?: string;
  color?: DaemonSessionGroupColor;
  group?: DaemonSessionGroup;
  sessions: DaemonSessionSummary[];
}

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
  onOpenHome?: () => void;
  onCollapsedChange: (collapsed: boolean) => void;
  onOpenSettings: () => void;
  onOpenAgents?: (view?: 'agents' | 'squads' | 'runtime') => void;
  onOpenPlugins: () => void;
  onOpenChannels: () => void;
  /** Opens the cross-Channel event timeline; absent when the host does not
   * offer it. */
  onOpenChannelEvents?: () => void;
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
  /** Opens disk diagnostics when the user clicks the disk warning strip. */
  onInspectDiskSpace?: () => void;
  onNewStandaloneSession?: () => Promise<boolean> | boolean;
  standaloneSessionsReloadToken?: number;
  onLoadSession: (
    sessionId: string,
    workspaceCwd?: string,
    artifactCount?: number,
    historyMode?: 'replace',
  ) => Promise<void> | void;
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
  /**
   * Opens the shared App-owned Add Workspace dialog. Omit this callback when
   * registration is unavailable; locked workspaces hide the action separately.
   */
  onOpenAddWorkspace?: () => void;
  workspaces?: DaemonWorkspaceCapability[];
  lockedWorkspaceCwd?: string;
  lockedWorkspace?: WebShellSidebarLockedWorkspace;
  branding?: false | WebShellSidebarBranding;
  primaryNav?: WebShellSidebarPrimaryNavOptions;
  /** Replace daemon history with navigation owned by an external session provider. */
  sessionContent?: ReactNode;
  sessionHeader?: ReactNode;
  managedWorkspaces?: ReactNode;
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
  onSelectCustomItem?: (item: WebShellSidebarCustomItem) => void;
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

// The cap scales with the window so wide displays can reveal full session
// names, but never exceeds half the window so the sidebar cannot crush the
// main content area. SIDEBAR_MAX_WIDTH is the floor, preserving the old
// fixed cap on small windows.
function getSidebarMaxWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_MAX_WIDTH;
  return Math.max(
    SIDEBAR_MAX_WIDTH,
    Math.floor(window.innerWidth * SIDEBAR_MAX_WIDTH_WINDOW_RATIO),
  );
}

function clampSidebarWidth(width: number, minWidth: number): number {
  return Math.min(getSidebarMaxWidth(), Math.max(minWidth, width));
}

// The sidebar never renders wider than half its container (the CSS width
// cap), and docked rail sidebars in the tablet band (761px–1024px) are
// capped at 38% of the container (floor 310px so the rail + brand header stay
// untruncated). Keep the drag paths aligned with that cap: persisting a width
// beyond it would store a value the user never saw. The stored preference
// keeps the window-derived cap (`clampSidebarWidth`), so a temporarily narrow
// host cannot shrink it.
function isDockedTabletContainer(
  containerWidth: number | undefined,
  railLayout: boolean,
): boolean {
  return (
    railLayout &&
    containerWidth !== undefined &&
    containerWidth > 760 &&
    containerWidth <= SIDEBAR_DOCKED_TABLET_MAX_CONTAINER_WIDTH
  );
}

function getSidebarDragMaxWidth(
  containerWidth?: number,
  railLayout = false,
): number {
  const windowMax = getSidebarMaxWidth();
  if (typeof window === 'undefined') return windowMax;
  const effectiveWidth = Math.min(
    window.innerWidth,
    containerWidth ?? window.innerWidth,
  );
  const halfContainer = Math.floor(effectiveWidth / 2);
  const containerCap = isDockedTabletContainer(containerWidth, railLayout)
    ? Math.min(
        halfContainer,
        Math.max(
          SIDEBAR_DOCKED_TABLET_MIN_WIDTH,
          Math.floor(effectiveWidth * SIDEBAR_DOCKED_TABLET_WIDTH_RATIO),
        ),
      )
    : halfContainer;
  return Math.min(windowMax, containerCap);
}

function clampSidebarVisualWidth(
  width: number,
  minWidth: number,
  containerWidth?: number,
  railLayout = false,
): number {
  return Math.min(
    getSidebarDragMaxWidth(containerWidth, railLayout),
    Math.max(minWidth, width),
  );
}

function readSidebarWidth(defaultWidth: number, minWidth: number): number {
  if (typeof window === 'undefined') return defaultWidth;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    const width = raw ? Number(raw) : defaultWidth;
    return Number.isFinite(width)
      ? clampSidebarWidth(width, minWidth)
      : defaultWidth;
  } catch {
    return defaultWidth;
  }
}

function writeSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
}

function IconNewChat() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/**
 * The dark theme uses the compact Qwen mark from https://thesvg.org/icon/qwen.
 * The light theme deliberately keeps the original blue artwork. Both are
 * inlined because the Web Shell CSP blocks remote images, and filled (not
 * stroked) so they opt out of the shared `.navIcon svg` stroke styling.
 */
function IconQwenLogo({ theme }: { theme: WebShellTheme }) {
  if (theme === WebShellThemeId.Dark) {
    return (
      <svg
        data-testid="qwen-brand-mark"
        viewBox="0 0 24 24"
        fill="currentColor"
        fillRule="evenodd"
        aria-hidden="true"
      >
        <path d="M12.604 1.34c.393.69.784 1.382 1.174 2.075a.18.18 0 00.157.091h5.552c.174 0 .322.11.446.327l1.454 2.57c.19.337.24.478.024.837-.26.43-.513.864-.76 1.3l-.367.658c-.106.196-.223.28-.04.512l2.652 4.637c.172.301.111.494-.043.77-.437.785-.882 1.564-1.335 2.34-.159.272-.352.375-.68.37-.777-.016-1.552-.01-2.327.016a.099.099 0 00-.081.05 575.097 575.097 0 01-2.705 4.74c-.169.293-.38.363-.725.364-.997.003-2.002.004-3.017.002a.537.537 0 01-.465-.271l-1.335-2.323a.09.09 0 00-.083-.049H4.982c-.285.03-.553-.001-.805-.092l-1.603-2.77a.543.543 0 01-.002-.54l1.207-2.12a.198.198 0 000-.197 550.951 550.951 0 01-1.875-3.272l-.79-1.395c-.16-.31-.173-.496.095-.965.465-.813.927-1.625 1.387-2.436.132-.234.304-.334.584-.335a338.3 338.3 0 012.589-.001.124.124 0 00.107-.063l2.806-4.895a.488.488 0 01.422-.246c.524-.001 1.053 0 1.583-.006L11.704 1c.341-.003.724.032.9.34zm-3.432.403a.06.06 0 00-.052.03L6.254 6.788a.157.157 0 01-.135.078H3.253c-.056 0-.07.025-.041.074l5.81 10.156c.025.042.013.062-.034.063l-2.795.015a.218.218 0 00-.2.116l-1.32 2.31c-.044.078-.021.118.068.118l5.716.008c.046 0 .08.02.104.061l1.403 2.454c.046.081.092.082.139 0l5.006-8.76.783-1.382a.055.055 0 01.096 0l1.424 2.53a.122.122 0 00.107.062l2.763-.02a.04.04 0 00.035-.02.041.041 0 000-.04l-2.9-5.086a.108.108 0 010-.113l.293-.507 1.12-1.977c.024-.041.012-.062-.035-.062H9.2c-.059 0-.073-.026-.043-.077l1.434-2.505a.107.107 0 000-.114L9.225 1.774a.06.06 0 00-.053-.031zm6.29 8.02c.046 0 .058.02.034.06l-.832 1.465-2.613 4.585a.056.056 0 01-.05.029.058.058 0 01-.05-.029L8.498 9.841c-.02-.034-.01-.052.028-.054l.216-.012 6.722-.012z" />
      </svg>
    );
  }
  return (
    <svg
      data-testid="qwen-brand-mark"
      viewBox="17.5 27.7 135.6 135.6"
      aria-hidden="true"
    >
      <path
        fill="#082DFF"
        d="M130.06,43.66h-33.37c0-1.42-.37-2.84-1.1-4.11l-4.47-7.74c-1.47-2.54-4.18-4.11-7.12-4.11h-8.93c-2.94,0-5.65,1.57-7.12,4.11l-13.68,23.69c-1.47,2.54-1.47,5.67,0,8.22l4.47,7.74c1.47,2.54,4.18,4.11,7.12,4.11h64.19c2.94,0,5.65-1.57,7.12-4.11l4.47-7.74c1.47-2.54,1.47-5.67,0-8.22l-4.47-7.74c-1.47-2.54-4.18-4.11-7.12-4.11Z"
      />
      <path
        fill="#082DFF"
        d="M19.75,83.66l16.68,28.9c-1.23.71-2.27,1.74-3.01,3.01l-4.47,7.74c-1.47,2.54-1.47,5.67,0,8.22l4.47,7.74c1.47,2.54,4.18,4.11,7.12,4.11h27.35c2.94,0,5.65-1.57,7.12-4.11l4.47-7.74c1.47-2.54,1.47-5.67,0-8.22l-32.1-55.59c-1.47-2.54-4.18-4.11-7.12-4.11h-8.93c-2.94,0-5.65,1.57-7.12,4.11l-4.47,7.74c-1.47,2.54-1.47,5.67,0,8.22Z"
      />
      <path
        fill="#082DFF"
        d="M109.55,159.19l16.68-28.9c1.23.71,2.64,1.1,4.11,1.1h8.93c2.94,0,5.65-1.57,7.12-4.11l4.47-7.74c1.47-2.54,1.47-5.67,0-8.22l-13.68-23.69c-1.47-2.54-4.18-4.11-7.12-4.11h-8.93c-2.94,0-5.65,1.57-7.12,4.11l-32.1,55.59c-1.47,2.54-1.47,5.67,0,8.22l4.47,7.74c1.47,2.54,4.18,4.11,7.12,4.11h8.93c2.94,0,5.65-1.57,7.12-4.11Z"
      />
    </svg>
  );
}

function BrandLogoImage({
  dataUri,
  theme,
}: {
  dataUri: string;
  theme: WebShellTheme;
}) {
  // A data URI the browser cannot decode (malformed XML, an xmlns-less root)
  // fires `error` and otherwise leaves a blank 28x28 box where the product mark
  // was. Fall back to the built-in mark — the same outcome a daemon-rejected
  // logo produces — instead of rendering nothing. But warn first: this is the
  // one failure the daemon's checks cannot see (it validates the root tag
  // only, never parses the body), so without a signal the white-labeled shell
  // silently shows the built-in mark beside the operator's own name forever.
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <IconQwenLogo theme={theme} />;
  }
  return (
    <img
      src={dataUri}
      alt=""
      onError={() => {
        console.warn(
          '[web-shell] brand logo could not be rendered; falling back to the built-in mark',
        );
        setFailed(true);
      }}
    />
  );
}

function IconChevron({ expanded }: { expanded: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      {expanded ? <path d="m6 9 6 6 6-6" /> : <path d="m9 6 6 6-6 6" />}
    </svg>
  );
}

function SessionMenu({
  onOpenChange,
  children,
}: {
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const openRef = useRef(false);
  useEffect(
    () => () => {
      // Radix emits no onOpenChange(false) when an open menu unmounts (its
      // row removed by a poll or preview slice); without the close signal the
      // collapsed surface's dismissal guards stay blocked forever.
      if (openRef.current) onOpenChange(false);
    },
    [onOpenChange],
  );
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        openRef.current = open;
        onOpenChange(open);
      }}
    >
      {children}
    </DropdownMenu>
  );
}

function SidebarSessionSurface({
  collapsed,
  label,
  status,
  statusLabel,
  width,
  open,
  onOpenChange,
  isCloseBlocked,
  onPendingGroupClose,
  home,
  children: defaultChildren,
  content,
  header,
}: {
  collapsed: boolean;
  label: string;
  status?: 'approval' | 'question' | 'completed';
  statusLabel?: string;
  width: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isCloseBlocked: (allowPendingGroupClose?: boolean) => boolean;
  onPendingGroupClose?: () => void;
  home?: {
    anchor: RefObject<HTMLButtonElement | null>;
    hidden: boolean;
    section: 'home' | 'channels' | 'live';
  };
  children: ReactNode;
  content?: ReactNode;
  header?: ReactNode;
}) {
  const { isRtl } = useI18n();
  const children = (
    <>
      {header}
      {content === undefined ? defaultChildren : content}
    </>
  );
  const closeTimerRef = useRef<number | undefined>(undefined);
  const pointerOpenRef = useRef(false);
  const interactionOpenRef = useRef(false);
  const focusInsideSurfaceRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = home?.anchor ?? triggerRef;
  if (home && open) pointerOpenRef.current = true;
  const changeOpen = useCallback(
    (nextOpen: boolean, allowPendingGroupClose = false) => {
      if (!nextOpen && isCloseBlocked(allowPendingGroupClose)) return;
      if (!nextOpen && allowPendingGroupClose) onPendingGroupClose?.();
      if (nextOpen && !open) focusInsideSurfaceRef.current = false;
      onOpenChange(nextOpen);
    },
    [isCloseBlocked, onOpenChange, onPendingGroupClose, open],
  );
  const cancelClose = useCallback(
    () => window.clearTimeout(closeTimerRef.current),
    [],
  );
  const closeAfterDelay = useCallback(() => {
    cancelClose();
    if (!pointerOpenRef.current) return;
    closeTimerRef.current = window.setTimeout(() => {
      // A hover-out must not unmount the surface while it holds keyboard
      // focus (search or rename inputs): the close would drop focus to body.
      // document.activeElement retargets to the shadow host in shadow-DOM
      // portal mode, so also probe the surface's own tree for :focus.
      if (
        contentRef.current?.contains(document.activeElement) ||
        contentRef.current?.querySelector(':focus')
      ) {
        return;
      }
      changeOpen(false);
    }, 150);
  }, [cancelClose, changeOpen]);

  useEffect(() => () => window.clearTimeout(closeTimerRef.current), []);

  const isHome = Boolean(home);

  useEffect(() => {
    if (!collapsed || !open) return;
    const handlePointerMove = (event: PointerEvent) => {
      if (!pointerOpenRef.current) return;
      // Shadow-DOM portal mode retargets event.target to the shadow host;
      // composedPath keeps the real node (same approach as App.tsx).
      const target =
        (event.composedPath()[0] as Node | undefined) ?? event.target;
      const insideSurface =
        target instanceof Node &&
        (anchorRef.current?.contains(target) ||
          contentRef.current?.contains(target));
      const insideNestedOverlay =
        target instanceof Element &&
        target.closest(
          '[data-slot="dropdown-menu-content"], [data-slot="popover-content"]',
        );
      if (!insideSurface && !insideNestedOverlay) {
        closeAfterDelay();
      } else {
        cancelClose();
      }
    };
    document.addEventListener('pointermove', handlePointerMove);
    const anchor = isHome ? anchorRef.current : null;
    if (anchor) {
      anchor.addEventListener('pointerleave', closeAfterDelay);
    }
    return () => {
      document.removeEventListener('pointermove', handlePointerMove);
      if (anchor) {
        anchor.removeEventListener('pointerleave', closeAfterDelay);
      }
      window.clearTimeout(closeTimerRef.current);
    };
  }, [anchorRef, cancelClose, closeAfterDelay, collapsed, isHome, open]);

  const surfaceContent = home ? (
    <div
      className={styles.homeColumn}
      hidden={home.hidden && !open}
      data-web-shell-home-column
      data-web-shell-sidebar-section={home.section}
    >
      {children}
    </div>
  ) : (
    children
  );
  if (!collapsed || (home && !open)) {
    return home ? (
      surfaceContent
    ) : (
      <div className={styles.sessionList}>{children}</div>
    );
  }

  return (
    <div className={home ? styles.homePopoverAnchor : styles.sessionList}>
      <Popover open={open} onOpenChange={changeOpen}>
        {home ? (
          home.anchor.current && (
            <PopoverAnchor virtualRef={{ current: home.anchor.current }} />
          )
        ) : (
          <PopoverTrigger asChild>
            <button
              ref={triggerRef}
              className={styles.pluginButton}
              type="button"
              aria-label={statusLabel ? `${label}: ${statusLabel}` : label}
              data-web-shell-collapsed-session-trigger
              onPointerEnter={() => {
                // Only an open initiated by the pointer uses hover semantics;
                // a graze over a keyboard-opened switcher must not suppress
                // focus restoration when it later closes.
                if (!open) pointerOpenRef.current = true;
                cancelClose();
                changeOpen(true);
              }}
              onPointerLeave={closeAfterDelay}
              onPointerDown={() => {
                if (!open) pointerOpenRef.current = true;
              }}
              onClick={(event) => {
                event.preventDefault();
                cancelClose();
                changeOpen(true);
              }}
              onKeyDown={() => {
                pointerOpenRef.current = false;
              }}
            >
              <span className={styles.navIcon}>
                <FolderClosedIcon size={16} strokeWidth={1.2} />
                {status && (
                  <span
                    className={cx(
                      styles.collapsedSessionStatusDot,
                      status === 'approval' &&
                        styles.collapsedSessionStatusApproval,
                      status === 'question' &&
                        styles.collapsedSessionStatusQuestion,
                    )}
                    data-web-shell-collapsed-session-status={status}
                    aria-hidden="true"
                  />
                )}
              </span>
            </button>
          </PopoverTrigger>
        )}
        <PopoverContent
          ref={contentRef}
          side={isRtl ? 'left' : 'right'}
          align="start"
          sideOffset={home ? 16 : 8}
          collisionPadding={8}
          onFocus={() => {
            focusInsideSurfaceRef.current = true;
          }}
          className={
            home
              ? cx(styles.sidebar, styles.railLayout, styles.homePopover)
              : styles.collapsedSessionPopover
          }
          style={
            {
              '--collapsed-session-popover-width': `${width}px`,
              '--web-shell-popover-z-index':
                'max(1, calc(var(--web-shell-dialog-backdrop-z-index, 50) - 10))',
            } as CSSProperties
          }
          aria-label={home ? label : undefined}
          data-web-shell-home-popover={home ? '' : undefined}
          data-web-shell-collapsed-session-switcher={home ? undefined : ''}
          onOpenAutoFocus={(event) => {
            if (pointerOpenRef.current) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            // Suppress Radix's focus restoration only while focus stayed
            // outside a pointer-opened surface; once focus has moved into
            // the content (search, rename), closing must return it to the
            // trigger like a keyboard-opened surface. Radix fires this
            // after the content unmounts, so the flag is tracked while the
            // surface is open instead of probed from document.activeElement.
            if (pointerOpenRef.current && !focusInsideSurfaceRef.current) {
              event.preventDefault();
            }
            pointerOpenRef.current = false;
            interactionOpenRef.current = false;
            focusInsideSurfaceRef.current = false;
          }}
          onEscapeKeyDown={() => {
            interactionOpenRef.current = false;
            if (home && focusInsideSurfaceRef.current) {
              home.anchor.current?.focus();
            }
            changeOpen(false, true);
          }}
          onPointerEnter={cancelClose}
          onPointerLeave={closeAfterDelay}
          onPointerDownCapture={() => {
            interactionOpenRef.current = true;
            cancelClose();
          }}
          onInteractOutside={(event) => {
            const originalEvent = event.detail.originalEvent;
            const originalTarget = originalEvent.composedPath()[0];
            const target = (originalTarget as Node | undefined) ?? event.target;
            if (
              target instanceof Element &&
              target.closest(
                '[data-slot="dropdown-menu-content"], [data-slot="popover-content"]',
              )
            ) {
              event.preventDefault();
            } else if (
              interactionOpenRef.current &&
              originalEvent.type === 'focusin'
            ) {
              event.preventDefault();
            } else {
              interactionOpenRef.current = false;
              changeOpen(false, true);
            }
          }}
        >
          {surfaceContent}
        </PopoverContent>
      </Popover>
    </div>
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
  splitSessionIds,
  canOpenSplitView,
  onNewSession,
  overloadPaused = false,
  overloadDetail,
  onOverloadRefused,
  onInspectOverload,
  diskSpace,
  onInspectDiskSpace,
  onNewStandaloneSession,
  standaloneSessionsReloadToken = 0,
  onLoadSession,
  onOpenHostSession,
  onSelectCurrentSession,
  onSessionArchived,
  onSessionRenameConfirmed,
  onSessionsDeleted,
  onError,
  theme,
  onThemeChange,
  mobileOpen,
  onMobileClose,
  selectedWorkspaceCwd,
  onSelectWorkspace,
  onOpenGitDiff,
  onOpenCommit,
  onOpenAddWorkspace,
  workspaces: providedWorkspaces,
  lockedWorkspaceCwd,
  lockedWorkspace: lockedWorkspaceOptions,
  branding,
  primaryNav: primaryNavOptions,
  sessionContent,
  sessionHeader,
  managedWorkspaces,
  managedArchivedSessions,
  archivedSessionsTarget,
  onSearchQueryChange,
  currentSessionActive = true,
  showSessionSourceSwitch = true,
  showLive = false,
  hideProjectHeader,
  sessionActions: sessionActionsOptions,
  footer,
  workspaceOverview,
  onOpenWorkspaceManagement,
  onNewWorktreeSession,
  projectFeaturesEnabled = true,
  onLoadStandaloneSession,
  onStandaloneNotice,
  onSelectCustomItem,
}: WebShellSidebarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [homePreviewOpen, setHomePreviewOpen] = useState(false);
  const homeTriggerRef = useRef<HTMLButtonElement>(null);
  const railNavRef = useRef<HTMLElement>(null);
  const [railHeight, setRailHeight] = useState(0);
  const [updateSlot, setUpdateSlot] = useState<HTMLDivElement | null>(null);
  const [desktopRelaySlot, setDesktopRelaySlot] =
    useState<HTMLDivElement | null>(null);
  const [localFilesSlot, setLocalFilesSlot] = useState<HTMLDivElement | null>(
    null,
  );
  // The rail subtree owns the More popover and tooltip hint; a layout or
  // drawer transition unmounts or reveals that owner under the pointer, so
  // reset alongside mobileOpen/collapsed/activePage — otherwise a newly opened
  // compact drawer immediately fires a stray rail tooltip over the header.
  // Opening the compact drawer slides the rail directly under the hamburger
  // button's resting pointer (x=12..52, y=12..52). Suppress synthetic mouse
  // pointerover tooltips until the user moves the pointer after opening.
  const railHintRequiresMoveRef = useRef(Boolean(mobileOpen));
  useLayoutEffect(() => {
    railHintRequiresMoveRef.current = Boolean(mobileOpen);
  }, [mobileOpen]);
  useEffect(() => {
    setMoreOpen(false);
    setHomePreviewOpen(false);
    setNavigationHint(null);
  }, [mobileOpen, collapsed, activePage, layout]);
  const railLayout = layout === 'rail';
  useLayoutEffect(() => {
    if (!railLayout) {
      setRailHeight(0);
      return;
    }
    const element = railNavRef.current;
    if (!element) return;
    const updateHeight = () => {
      const computed =
        typeof window !== 'undefined' &&
        typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(element)
          : null;
      const parsedPaddingY =
        (Number.parseFloat(computed?.paddingTop ?? '') || 0) +
        (Number.parseFloat(computed?.paddingBottom ?? '') || 0);
      const paddingY = parsedPaddingY > 0 ? parsedPaddingY : 20;
      const next = Math.max(0, Math.round(element.clientHeight - paddingY));
      setRailHeight((current) => (current === next ? current : next));
    };
    updateHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(element);
    return () => observer.disconnect();
  }, [railLayout, mobileOpen]);
  const [navigationHint, setNavigationHint] =
    useState<HTMLButtonElement | null>(null);
  // Every other clear site is a DOM handler on the rail `<nav>`, and removed
  // elements fire neither pointerout nor blur — so an unmounted rail (or just
  // an unmounted hinted button, when its feature gate flips) would leave the
  // tooltip Popover open against a detached node, painting a stale label at
  // the viewport origin when the rail returns. No dependency array: a dep
  // list cannot observe a child's unmount, and the early return keeps this
  // free on every render that has no hint to drop.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- must re-check every render: the hinted button can unmount while both deps stay unchanged
  useEffect(() => {
    if (navigationHint === null) return;
    if (!railLayout || !navigationHint.isConnected) setNavigationHint(null);
  });
  // Column-restoring entries (Home, Channels, Live) must leave the collapsed
  // state behind or a collapsed user's click appears to do nothing; full-page
  // entries keep the column hidden regardless, so they leave the persisted
  // collapse preference untouched. Only an actually collapsed rail restores:
  // the mobile drawer forces `collapsed` false, and writing the expansion
  // from there would silently clear the user's desktop collapse preference.
  const openNavigation = (
    open: (() => void) | undefined,
    restoresColumn = false,
  ) => {
    if (railLayout) {
      setMoreOpen(false);
      setHomePreviewOpen(false);
      if (restoresColumn && collapsed) onCollapsedChange(false);
    }
    open?.();
  };
  const handleLoadStandaloneSession = useMemo(
    () =>
      onLoadStandaloneSession
        ? (sessionId: string, displayName?: string) => {
            setHomePreviewOpen(false);
            return onLoadStandaloneSession(sessionId, displayName);
          }
        : undefined,
    [onLoadStandaloneSession],
  );
  const { t, isRtl, language } = useI18n();
  const brand = useBrand();
  const brandName = useBrandName();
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
        footer === false
          ? []
          : (footer?.items ??
            (isDesktopShell()
              ? DESKTOP_DEFAULT_FOOTER_ITEMS
              : DEFAULT_FOOTER_ITEMS)),
      ),
    [footer],
  );
  const primaryNavItems = useMemo(
    () => new Set(primaryNavOptions?.items ?? DEFAULT_PRIMARY_NAV_ITEMS),
    [primaryNavOptions?.items],
  );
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
  const hasBaseMoreContent =
    footer !== false &&
    ([...footerItems].some(
      (item) => item !== 'collapse' && item !== 'settings',
    ) ||
      footerCustomItems.length > 0);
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
  const isNarrowSidebar =
    narrowViewport || (containerWidth !== undefined && containerWidth <= 280);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const viewport = window.matchMedia('(max-width: 280px)');
    setNarrowViewport(viewport.matches);
    const onViewportChange = (event: MediaQueryListEvent) =>
      setNarrowViewport(event.matches);
    viewport.addEventListener('change', onViewportChange);
    return () => {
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
  const questionSortSupported =
    connection.capabilities?.features?.includes(
      'session_last_user_prompt_sort',
    ) === true;
  const recencySortSupported =
    connection.capabilities?.features?.includes('session_recency_sort') ===
    true;
  const sessionSortSupported = questionSortSupported || recencySortSupported;
  const sortHost = focusedHostOrigin.replace(/\/+$/, '');
  const [sortPreference, setSortPreference] = useState(() => ({
    host: sortHost,
    value: readSessionSort(sortHost, 'recencyAt'),
  }));
  const sessionSort = resolveSessionSort(
    sortHost,
    connection.capabilities?.features,
    sortPreference.host === sortHost ? sortPreference.value : undefined,
  );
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
  const [archivedSortPreference, setArchivedSortPreference] = useState(() => ({
    host: sortHost,
    value: readArchivedSessionSort(sortHost),
  }));
  const rawArchivedSort =
    archivedSortPreference.host === sortHost
      ? archivedSortPreference.value
      : readArchivedSessionSort(sortHost);
  const effectiveArchivedSort: ArchivedSessionSort =
    !questionSortSupported && rawArchivedSort === 'lastUserPromptAt'
      ? 'updatedAt'
      : rawArchivedSort;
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
  const archivedServerSortBy = toServerArchivedSortBy(
    effectiveArchivedSort,
    questionSortSupported,
  );
  const channelManagementEnabled = Boolean(
    workspace.capabilities?.features.includes('channel_management'),
  );
  const channelGroupingEnabled =
    sessionContent === undefined &&
    selectedSessionSource === 'channel' &&
    channelManagementEnabled;
  const {
    data: channelCatalogData,
    catalog: channelTypeCatalog,
    channels: channelInstances,
    reload: reloadChannelCatalog,
    error: channelCatalogError,
  } = useChannels({
    autoLoad: channelGroupingEnabled,
    enabled: channelGroupingEnabled,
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
  };
  // Display-only ordering preference, scoped per daemon host so two hosts
  // never share one list. Workspaces the stored order does not mention (new
  // registrations) keep the daemon's order after the listed ones.
  const workspaceOrderScope = useMemo(
    () => (workspace.baseUrl || window.location.origin).replace(/\/+$/, ''),
    [workspace.baseUrl],
  );
  const workspaceOrderFeatures =
    workspace.capabilities?.features ?? connection.capabilities?.features;
  const registeredPrimaryWorkspace = workspaces.find((entry) => entry.primary);
  const primaryWorkspaceCwd =
    registeredPrimaryWorkspace?.cwd ??
    workspace.capabilities?.workspaceCwd ??
    connection.workspaceCwd;
  const {
    order: workspaceOrder,
    canReorder,
    saveOrder,
  } = useWorkspaceOrder({
    client: workspace.client,
    scope: workspaceOrderScope,
    primaryWorkspaceCwd,
    serverEnabled: workspaceOrderFeatures?.includes('workspace_order') === true,
    onError: (error) =>
      onError(
        new Error(t('sidebar.workspaceOrderError'), { cause: error }),
        t('sidebar.workspaceOrderError'),
      ),
  });
  const canReorderWorkspaces =
    workspaceOrderFeatures !== undefined && canReorder;
  const workspaceCatalogAdvertised =
    workspaces.length > 0 ||
    workspace.capabilities?.workspaces !== undefined ||
    connection.capabilities?.workspaces !== undefined;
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
  const liveStateWorkspaceCwds = useMemo(
    () =>
      displayedWorkspaces
        .filter(
          (entry) =>
            entry.kind !== 'live' && entry.trusted && isAbsolutePath(entry.cwd),
        )
        .map((entry) => entry.cwd),
    [displayedWorkspaces],
  );
  const liveStateWorkspaceCwdSet = useMemo(
    () => new Set(liveStateWorkspaceCwds),
    [liveStateWorkspaceCwds],
  );
  const liveStateGroupWorkspaceCwds = useMemo(
    () =>
      organizationEnabled && !channelGroupingEnabled
        ? displayedWorkspaces
            .filter(
              (entry) =>
                entry.kind !== 'live' &&
                entry.trusted &&
                isAbsolutePath(entry.cwd),
            )
            .map((entry) => entry.cwd)
        : [],
    [channelGroupingEnabled, displayedWorkspaces, organizationEnabled],
  );
  const workspaceSessionLiveStateEnabled =
    workspaceSessionLiveStateSupported && liveStateWorkspaceCwds.length > 0;
  const primaryWorkspaceSessionLiveStateEnabled = Boolean(
    workspaceSessionLiveStateEnabled &&
      primaryWorkspaceCwd &&
      liveStateWorkspaceCwdSet.has(primaryWorkspaceCwd),
  );
  const primaryWorkspaceLiveStateGroupsEnabled = Boolean(
    primaryWorkspaceSessionLiveStateEnabled &&
      primaryWorkspaceCwd &&
      liveStateGroupWorkspaceCwds.includes(primaryWorkspaceCwd),
  );
  const secondaryWorkspaceCwds = useMemo(
    () =>
      displayedWorkspaces
        .filter((entry) => !entry.primary && entry.trusted)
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
  const {
    sessions,
    loading,
    error,
    data: sessionsPage,
    nextCursor: sessionsNextCursor,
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
    ...(sessionSortSupported ? { sortBy: sessionSort } : {}),
    ...(selectedSessionSource ? { sourceType: selectedSessionSource } : {}),
    ...(organizationEnabled
      ? { view: 'organized' as const, group: 'all' }
      : {}),
  });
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
    useWebShellSessions({
      autoLoad:
        sessionCatalogRequestsEnabled &&
        loadPinnedSessions &&
        !primaryWorkspaceSessionLiveStateEnabled,
      enabled: loadPinnedSessions && includePrimaryWorkspaceSessions,
      pageSize: SESSION_LIST_PAGE_SIZE,
      archiveState: 'active',
      ...(selectedSessionSource ? { sourceType: selectedSessionSource } : {}),
      view: 'organized',
      group: 'pinned',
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
      (effectiveArchiveType === 'channels' &&
        archivedWorkspaceFilter === '__standalone__') ||
      (effectiveArchiveType === 'cloud' && archivedWorkspaceFilter !== 'all')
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
  const [bindPrCandidate, setBindPrCandidate] =
    useState<DaemonSessionSummary | null>(null);
  const [bindPrSubmitting, setBindPrSubmitting] = useState(false);
  const [bindPrError, setBindPrError] = useState<string | undefined>();
  const [moveCandidate, setMoveCandidate] =
    useState<DaemonSessionSummary | null>(null);
  const [moveSubmitting, setMoveSubmitting] = useState(false);
  const [moveError, setMoveError] = useState<string | undefined>();
  const [bulkDeleteCandidate, setBulkDeleteCandidate] = useState<{
    sessions: readonly DaemonSessionSummary[];
    skippedCount: number;
  } | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedSessions, setSelectedSessions] = useState(
    () => new Map<string, DaemonSessionSummary>(),
  );
  const [bulkWorking, setBulkWorking] = useState(false);
  const [primaryGroupVisibleCounts, setPrimaryGroupVisibleCounts] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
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
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return;
      const target = (event.composedPath()[0] ?? event.target) as Node | null;
      if (
        target instanceof Element &&
        target.closest('[data-web-terminal]') !== null
      )
        return;
      // When the sidebar is docked alongside the chat/terminal/panels, only
      // intercept Escape originating inside the sidebar (or unfocused body) so
      // Escape inside the composer, web terminal, or modal dialogs keeps
      // reaching its owner. Inside an open compact drawer, the drawer is modal
      // and App's drawer Escape handler yields on
      // [data-web-shell-sidebar-selection-mode] so the first Escape exits
      // selection without closing the drawer.
      const insideSidebar =
        target instanceof Element &&
        (sidebarRef.current?.contains(target) ||
          target.closest('[data-sidebar-shell]') !== null);
      const onDocumentRoot =
        target === null ||
        target === document ||
        target === document.body ||
        target === document.documentElement;
      if (!mobileOpen && !insideSidebar && !onDocumentRoot) return;
      exitSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    selectionMode,
    bulkWorking,
    bulkDeleteCandidate,
    mobileOpen,
    exitSelection,
  ]);
  const [actionSheetTarget, setActionSheetTarget] =
    useState<ActionSheetTarget | null>(null);
  const [actionSheetGroupsLoading, setActionSheetGroupsLoading] =
    useState(false);
  const [renameDialogTarget, setRenameDialogTarget] = useState<{
    session: DaemonSessionSummary;
    value: string;
  } | null>(null);
  const [groupMenu, setGroupMenu] = useState<GroupMenuState | null>(null);
  const groupMenuOpenRef = useRef(groupMenu !== null);
  useEffect(() => {
    groupMenuOpenRef.current = groupMenu !== null;
  }, [groupMenu]);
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
  const sidebarMinWidth =
    SIDEBAR_MIN_WIDTH + (railLayout ? SIDEBAR_RAIL_WIDTH : 0);
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readSidebarWidth(
      SIDEBAR_DEFAULT_WIDTH + (railLayout ? SIDEBAR_RAIL_WIDTH : 0),
      sidebarMinWidth,
    ),
  );
  useEffect(() => {
    setSidebarWidth(
      readSidebarWidth(
        SIDEBAR_DEFAULT_WIDTH + (railLayout ? SIDEBAR_RAIL_WIDTH : 0),
        sidebarMinWidth,
      ),
    );
  }, [railLayout, sidebarMinWidth]);
  const [projectExpanded, setProjectExpanded] = useState(() =>
    readPrimaryExpanded(),
  );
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
  const [workspaceDrag, setWorkspaceDrag] = useState<{
    cwd: string;
    targetCwd?: string;
    after: boolean;
  } | null>(null);
  const workspaceDragStartRef = useRef<
    | {
        timer: number;
        cwd: string;
      }
    | undefined
  >(undefined);
  const sidebarBodyRef = useRef<HTMLDivElement>(null);
  const workspaceDragScrollTopRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(workspaceDragStartRef.current?.timer);
    workspaceDragStartRef.current = undefined;
    workspaceDragScrollTopRef.current = undefined;
    setWorkspaceExpansionRequest(undefined);
    setSecondaryWorkspaceExpanded({});
    setWorkspaceDrag(null);
    return () => window.clearTimeout(workspaceDragStartRef.current?.timer);
  }, [workspaceOrderScope, primaryWorkspaceCwd]);
  useEffect(() => {
    if (workspaceDrag) return;
    const scrollTop = workspaceDragScrollTopRef.current;
    if (scrollTop === undefined) return;
    workspaceDragScrollTopRef.current = undefined;
    if (sidebarBodyRef.current) sidebarBodyRef.current.scrollTop = scrollTop;
  }, [workspaceDrag]);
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
  const [workspaceSessionsReloadToken, setWorkspaceSessionsReloadToken] =
    useState(0);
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
  }, [projectExpanded, primaryWorkspaceExpansionId, selectedSessionSource]);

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
    if (!searchOpen) onSearchQueryChange?.('');
  }, [onSearchQueryChange, searchOpen]);
  const [isResizing, setIsResizing] = useState(false);
  const [completedUnreadIds, setCompletedUnreadIds] = useState<Set<string>>(
    () => new Set(),
  );
  const sidebarRef = useRef<HTMLElement>(null);
  const groupMenuRef = useRef<HTMLDivElement>(null);
  // Portal content and the More trigger may live in different DOM roots.
  const groupMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const groupMenuOpeningRef = useRef(false);
  const groupMenuRequestRef = useRef(0);
  const invalidateGroupCatalogRequests = useCallback((): number => {
    const requestId = groupMenuRequestRef.current + 1;
    groupMenuRequestRef.current = requestId;
    groupMenuOpeningRef.current = false;
    setGroupMenu(null);
    setActionSheetGroupsLoading(false);
    return requestId;
  }, []);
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
      renameDialogTarget !== null,
    [
      actionSheetTarget,
      bulkDeleteCandidate,
      deleteCandidate,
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
  const resizeTeardownRef = useRef<((updateState: boolean) => void) | null>(
    null,
  );
  const [visibleRecentRows, setVisibleRecentRows] = useState('[]');
  const visibleRecentRowKeys = useMemo<Set<string>>(
    () => new Set(JSON.parse(visibleRecentRows) as string[]),
    [visibleRecentRows],
  );
  const [selectedSessionRow, setSelectedSessionRow] = useState<{
    identity: string;
    recent: boolean;
  } | null>(null);
  const [pendingRecentCreation, setPendingRecentCreation] = useState<{
    previousIdentity: string | null;
  } | null>(null);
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
  const currentSessionIdentity = currentSessionId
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
  const activityDateMode = sessionGroupBy === 'activityDate';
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
    recencySortSupported,
    currentKey: activityCurrentKey,
    onArchivedCurrent: (entry) =>
      onSessionArchived?.(entry.session.sessionId, entry.session.workspaceCwd),
  });
  useEffect(() => {
    setActivityOpen(false);
  }, [workspace.client, lockedWorkspaceCwd, activityEnabled]);
  const toggleActivity = useCallback(() => {
    if (!activityEnabled) return;
    if (!activityOpen) {
      setSearchOpen(false);
    }
    setActivityOpen((value) => !value);
    if (!homePreviewOpen) {
      if (collapsed) onCollapsedChange(false);
      if (homeHidden) onOpenHome?.();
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
  useEffect(() => {
    if (connection.loadingTranscript || !currentSessionActive) {
      setPendingRecentCreation(null);
      return;
    }
    if (
      pendingRecentCreation &&
      currentRowIdentity &&
      currentRowIdentity !== pendingRecentCreation.previousIdentity
    ) {
      setSelectedSessionRow({ identity: currentRowIdentity, recent: true });
      setPendingRecentCreation(null);
    }
  }, [
    connection.loadingTranscript,
    currentSessionActive,
    currentRowIdentity,
    pendingRecentCreation,
  ]);
  const [catalogChangeToken, setCatalogChangeToken] = useState(0);
  const liveStateGroupCatalogs = useWorkspaceSessionLiveState(
    workspace.client,
    {
      enabled: workspaceSessionLiveStateEnabled,
      batchEnabled: workspaceSessionLiveStateBatchSupported,
      pollIntervalMs: workspace.capabilities?.sessionLiveStatePollIntervalMs,
      workspaceCwds: liveStateWorkspaceCwds,
      groupWorkspaceCwds: liveStateGroupWorkspaceCwds,
      onCatalogVersionChange: () => setCatalogChangeToken((count) => count + 1),
    },
  );
  const primaryLiveStateGroupCatalog = primaryWorkspaceCwd
    ? liveStateGroupCatalogs.get(primaryWorkspaceCwd)
    : undefined;
  const secondaryActiveQueries = useMemo<SessionCatalogQuery[]>(
    () =>
      secondaryWorkspaceCwds.map((workspaceCwd) => ({
        routeKind: 'qualified',
        workspaceCwd,
        options: {
          pageSize: SESSION_LIST_PAGE_SIZE,
          archiveState: 'active',
          ...(selectedSessionSource
            ? { sourceType: selectedSessionSource }
            : {}),
          ...(organizationEnabled
            ? { view: 'organized' as const, group: 'all' }
            : {}),
        },
      })),
    [organizationEnabled, secondaryWorkspaceCwds, selectedSessionSource],
  );
  const secondaryStatusQueriesActive =
    sessionCatalogRequestsEnabled &&
    statusSurfaceHidden &&
    !secondaryWorkspaceSessionLiveStateEnabled;
  // Poll cadence follows the previous render's catalog, mirroring the primary
  // catalog: fast while something runs, idle otherwise.
  const [secondaryActiveRunning, setSecondaryActiveRunning] = useState(false);
  const secondaryActiveSnapshots = useSessionCatalogQueries(
    workspace.client,
    secondaryActiveQueries,
    {
      autoLoad: secondaryStatusQueriesActive,
      pollIntervalMs: secondaryStatusQueriesActive
        ? secondaryActiveRunning
          ? ACTIVE_SESSION_POLL_INTERVAL_MS
          : IDLE_SESSION_POLL_INTERVAL_MS
        : undefined,
    },
  );
  const secondaryActiveSessions = useMemo(
    () =>
      secondaryActiveSnapshots.flatMap(
        (snapshot) => snapshot.page?.sessions ?? [],
      ),
    [secondaryActiveSnapshots],
  );
  const secondaryActiveRunningNow = secondaryActiveSessions.some(
    (session) =>
      session.hasActivePrompt || session.activeWorkState === 'active',
  );
  if (secondaryActiveRunningNow !== secondaryActiveRunning) {
    setSecondaryActiveRunning(secondaryActiveRunningNow);
  }
  const secondaryPinnedQueries = useMemo<SessionCatalogQuery[]>(
    () =>
      secondaryWorkspaceCwds.map((workspaceCwd) => ({
        routeKind: 'qualified',
        workspaceCwd,
        options: {
          pageSize: SESSION_LIST_PAGE_SIZE,
          archiveState: 'active',
          ...(selectedSessionSource
            ? { sourceType: selectedSessionSource }
            : {}),
          view: 'organized',
          group: 'pinned',
        },
      })),
    [secondaryWorkspaceCwds, selectedSessionSource],
  );
  const secondaryPinnedSnapshots = useSessionCatalogQueries(
    workspace.client,
    secondaryPinnedQueries,
    {
      autoLoad:
        sessionCatalogRequestsEnabled &&
        !secondaryWorkspaceSessionLiveStateEnabled,
      enabled: organizationEnabled && selectedSessionSource !== 'channel',
    },
  );
  const secondaryPinnedSessions = useMemo(
    () =>
      secondaryPinnedSnapshots.flatMap(
        (snapshot) => snapshot.page?.sessions ?? [],
      ),
    [secondaryPinnedSnapshots],
  );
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
  const orderedProjectWorkspaces = useMemo(
    () => orderWorkspaces(projectWorkspaces, workspaceOrder),
    [projectWorkspaces, workspaceOrder],
  );
  const renderedProjectWorkspaces = activityDateMode
    ? []
    : orderedProjectWorkspaces;
  useEffect(() => {
    const sourceCwd = workspaceDrag?.cwd ?? workspaceDragStartRef.current?.cwd;
    if (
      sourceCwd &&
      (!canReorderWorkspaces ||
        lockedWorkspaceCwd ||
        projectWorkspaces.length < 2 ||
        !projectWorkspaces.some((entry) => entry.cwd === sourceCwd))
    ) {
      window.clearTimeout(workspaceDragStartRef.current?.timer);
      workspaceDragStartRef.current = undefined;
      setWorkspaceDrag(null);
    }
  }, [
    workspaceDrag,
    projectWorkspaces,
    canReorderWorkspaces,
    lockedWorkspaceCwd,
  ]);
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
    (cwd: string, direction: -1 | 1) => {
      const next = moveWorkspace(
        orderedProjectWorkspaces.map((entry) => entry.cwd),
        cwd,
        direction,
      );
      if (!next) return;
      void saveOrder(next);
    },
    [orderedProjectWorkspaces, saveOrder],
  );
  const resolveSessionWorkspaceScope = useCallback(
    (session: DaemonSessionSummary): SessionWorkspaceScope =>
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: session.workspaceCwd,
        workspaces,
        workspaceCatalogAdvertised,
        primaryWorkspaceCwd,
        lockedWorkspaceCwd,
        allowImplicitPrimaryFallback: true,
      }),
    [
      lockedWorkspaceCwd,
      primaryWorkspaceCwd,
      workspaceCatalogAdvertised,
      workspaces,
    ],
  );
  const getSessionWorkspaceCwd = useCallback(
    (session: DaemonSessionSummary) =>
      resolveSessionWorkspaceScope(session).cwd,
    [resolveSessionWorkspaceScope],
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
  const pinnedSessions = useMemo(() => {
    const byId = new Map<string, DaemonSessionSummary>();
    const addCandidate = (
      session: DaemonSessionSummary,
      options: { requirePinned: boolean },
    ): void => {
      if (!matchesSessionSource(session, selectedSessionSource)) return;
      if (workspaceFilter === 'standalone') return;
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
    // The all-sessions page carries optimistic pins before the pinned page
    // refetch lands.
    for (const rawSession of sessions) {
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
    optimisticPins,
    primaryPinnedSessions,
    selectedSessionSource,
    secondaryPinnedSessions,
    sessions,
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
  // Archived, worktree-bound and Live sessions stay where they are; the daemon refuses
  // the rest of its unsupported cases with a reason the dialog shows.
  const getMoveTargets = useCallback(
    (session: DaemonSessionSummary) => {
      if (
        lockedWorkspaceCwd ||
        !sessionMoveEnabled ||
        !sessionActionItems.has('move') ||
        session.isArchived === true ||
        session.worktree ||
        session.sourceType === 'qwen-live'
      ) {
        return [];
      }
      const scope = resolveSessionWorkspaceScope(session);
      if (scope.kind === 'unknown' || scope.kind === 'untrusted') return [];
      if (workspaces.some((entry) => entry.cwd === scope.cwd && entry.ssh)) {
        return [];
      }
      return workspaces.filter(
        (entry) =>
          entry.trusted &&
          !entry.ssh &&
          entry.kind !== 'live' &&
          entry.cwd !== scope.cwd,
      );
    },
    [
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
      canBulkDeleteSession(session),
    [canArchiveSession, canBulkDeleteSession, canOrganizeSession],
  );
  const canUnarchiveSession = useCallback(
    (session: DaemonSessionSummary) =>
      sessionActionItems.has('archive') && canMutateSessionArchive(session),
    [canMutateSessionArchive, sessionActionItems],
  );

  const removeArchivedExtraSession = useCallback(
    (targetIdentity: string) => {
      setArchivedExtraPagesByCwd((current) => {
        let changed = false;
        const next: Record<string, ArchivedExtraPageState> = {};
        for (const [cwd, entry] of Object.entries(current)) {
          const filtered = entry.sessions.filter(
            (candidate) => getIdentityForSession(candidate) !== targetIdentity,
          );
          if (filtered.length !== entry.sessions.length) {
            changed = true;
            next[cwd] = { ...entry, sessions: filtered };
          } else {
            next[cwd] = entry;
          }
        }
        return changed ? next : current;
      });
    },
    [getIdentityForSession],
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
  const sidebarStyle = {
    '--web-shell-sidebar-width': `${sidebarWidth}px`,
    ...(containerWidth
      ? { '--web-shell-sidebar-container-width': `${containerWidth}px` }
      : {}),
    '--web-shell-sidebar-min-width': `${sidebarMinWidth}px`,
    '--web-shell-sidebar-max-width': `${getSidebarMaxWidth()}px`,
  } as CSSProperties;
  const newSessionDisabled = creatingSession || overloadPaused;
  const diskAlertActive = hasActiveDiskAlert(diskSpace);
  const renderHealthStrips = (compactRail = false) => (
    <SidebarHealthStrips
      overloadPaused={overloadPaused}
      overloadLabel={t('sidebar.overloadPaused')}
      overloadDetail={overloadDetail}
      onInspectOverload={() =>
        openNavigation(onInspectOverload ?? onOpenDaemonStatus)
      }
      diskSpace={diskSpace}
      onInspectDiskSpace={() =>
        openNavigation(onInspectDiskSpace ?? onOpenDaemonStatus)
      }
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

  const reloadGroups = useCallback(async () => {
    if (!organizationEnabled || channelGroupingEnabled) {
      setGroups([]);
      setMenuGroups([]);
      setColorOptions([]);
      setGroupsCatalogReady(true);
      return;
    }
    if (primaryWorkspaceLiveStateGroupsEnabled) return;
    try {
      const catalog = await workspaceActions.listSessionGroups();
      setGroups(catalog.groups);
      setMenuGroups(catalog.groups);
      setColorOptions(catalog.colorOptions);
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
    t,
    workspaceActions,
  ]);

  useEffect(() => {
    if (!organizationEnabled || channelGroupingEnabled) {
      setGroups([]);
      setMenuGroups([]);
      setColorOptions([]);
      setGroupsCatalogReady(true);
      return;
    }
    if (!includePrimaryWorkspaceSessions) {
      setGroups([]);
      setMenuGroups([]);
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

  useEffect(
    () => () => {
      resizeTeardownRef.current?.(false);
    },
    [],
  );

  // The max width derives from window size, so re-clamp when the window
  // shrinks below a previously stored wider sidebar.
  useEffect(() => {
    function handleWindowResize() {
      setSidebarWidth((current) => clampSidebarWidth(current, sidebarMinWidth));
    }
    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, [sidebarMinWidth]);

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
  const channelCatalogPollInFlightRef = useRef(false);
  useEffect(() => {
    if (!daemonAvailable || !channelGroupingEnabled) return;
    // Back off on the channels hook's OWN failures too — a persistently
    // failing channels endpoint must not be re-requested every 2s.
    const pollInterval =
      !error && !channelCatalogError
        ? ACTIVE_SESSION_POLL_INTERVAL_MS
        : IDLE_SESSION_POLL_INTERVAL_MS;
    const intervalId = window.setInterval(() => {
      if (document.hidden || channelCatalogPollInFlightRef.current) return;
      channelCatalogPollInFlightRef.current = true;
      void reloadChannelCatalog().finally(() => {
        channelCatalogPollInFlightRef.current = false;
      });
    }, pollInterval);
    return () => window.clearInterval(intervalId);
  }, [
    daemonAvailable,
    channelCatalogError,
    channelGroupingEnabled,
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
  const previousStatusSurfaceHiddenRef = useRef(statusSurfaceHidden);
  if (statusSurfaceHidden && !previousStatusSurfaceHiddenRef.current) {
    hiddenSinceRef.current = Date.now();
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
    (workspaceCwd?: string, fromRecent = false) => {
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
      setPendingRecentCreation(
        fromRecent ? { previousIdentity: currentRowIdentity } : null,
      );
      void (async () => {
        try {
          const created = await onNewSession(workspaceCwd);
          if (!created) setPendingRecentCreation(null);
          if (created && sessionContent === undefined) {
            bumpWorkspaceReload();
            const ownerCwd = workspaceCwd ?? primaryWorkspaceCwd;
            if (ownerCwd) {
              sessionCatalogController.refreshWorkspace(ownerCwd);
            }
          }
        } catch (err) {
          setPendingRecentCreation(null);
          if (!isAbortError(err)) {
            onError(err, t('sidebar.newSessionFailed'));
          }
        } finally {
          creatingSessionRef.current = false;
          setCreatingSession(false);
        }
      })();
    },
    [
      bumpWorkspaceReload,
      currentRowIdentity,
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
    ) => {
      const sessionIdentity = getSessionIdentity(
        sessionId,
        workspaceCwd || primaryWorkspaceCwd,
      );
      if (sessionIdentity === currentSessionIdentity) {
        onSelectCurrentSession?.();
        return;
      }
      if (busySessionIdsRef.current.has(sessionIdentity)) return;
      setCompletedUnreadIds((current) => {
        if (!current.has(sessionIdentity)) return current;
        const next = new Set(current);
        next.delete(sessionIdentity);
        return next;
      });
      setSessionBusy(sessionId, true, workspaceCwd);
      void (async () => {
        try {
          // Preserve the two-argument call shape when no count is known:
          // embedders (and their tests) pin the exact argument list, and an
          // explicit undefined third argument is a different call.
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
          if (!isAbortError(err)) {
            onError(err, t('sidebar.switchFailed'));
          }
        } finally {
          setSessionBusy(sessionId, false, workspaceCwd);
        }
      })();
    },
    [
      currentSessionIdentity,
      onError,
      onLoadSession,
      onSelectCurrentSession,
      primaryWorkspaceCwd,
      setSessionBusy,
      t,
    ],
  );

  const moveFollowState = {
    navigation: useWebShellNavigation(),
    currentSessionIdentity,
    handleLoadSession,
    lockedWorkspaceCwd,
    client: workspace.client,
  };
  const moveFollowStateRef = useRef(moveFollowState);
  moveFollowStateRef.current = moveFollowState;

  const submitMove = useCallback(
    async (session: DaemonSessionSummary, targetCwd: string) => {
      const sessionId = session.sessionId;
      const sourceCwd = getSessionWorkspaceCwd(session);
      const {
        client,
        navigation,
        currentSessionIdentity: startingIdentity,
      } = moveFollowStateRef.current;
      const sourceIdentity = getIdentityForSession(session);
      const wasCurrent = startingIdentity === sourceIdentity;
      const source = workspaces.find((entry) => entry.cwd === sourceCwd);
      const recordMove = source
        ? navigation?.trackSessionMove(
            sessionId,
            source.primary ? undefined : source.id,
          )
        : undefined;
      const releaseSource = wasCurrent
        ? navigation?.holdSessionForMove(sessionId)
        : undefined;
      setMoveSubmitting(true);
      setMoveError(undefined);
      try {
        const result = await client.moveSession(sessionId, {
          targetCwd,
          ...(sourceCwd ? { workspaceCwd: sourceCwd } : {}),
        });
        setMoveCandidate(null);
        const current = moveFollowStateRef.current;
        if (recordMove && current.client === client) {
          const target = workspaces.find(
            (entry) => entry.cwd === result.workspaceCwd,
          );
          if (target) recordMove(target.primary ? undefined : target.id);
        }
        // The daemon can clear the source attachment before the move response.
        if (
          wasCurrent &&
          sidebarMountedRef.current &&
          !current.lockedWorkspaceCwd &&
          current.client === client &&
          current.navigation?.historyRevision === navigation?.historyRevision &&
          (current.currentSessionIdentity === sourceIdentity ||
            current.currentSessionIdentity === null) &&
          (releaseSource === undefined || releaseSource(true))
        ) {
          current.handleLoadSession(
            sessionId,
            result.workspaceCwd,
            undefined,
            releaseSource ? 'replace' : undefined,
          );
        }
      } catch (err) {
        const body = (err as { body?: { code?: unknown } } | null)?.body;
        setMoveError(
          body?.code === 'session_busy'
            ? t('sidebar.moveRunningDisabled')
            : err instanceof Error && err.message
              ? err.message
              : t('sidebar.moveToWorkspaceFailed'),
        );
      } finally {
        releaseSource?.(false);
        setMoveSubmitting(false);
        bumpWorkspaceReload();
        for (const cwd of [sourceCwd, targetCwd]) {
          if (cwd) sessionCatalogController.refreshWorkspace(cwd);
        }
      }
    },
    [
      bumpWorkspaceReload,
      getIdentityForSession,
      getSessionWorkspaceCwd,
      sessionCatalogController,
      t,
      workspaces,
    ],
  );

  const livePendingContent = livePresence ? (
    <>
      <LoaderCircleIcon aria-hidden="true" />
      <span>{t('sidebar.liveVoicePending')}</span>
    </>
  ) : null;
  const liveCoordinator = livePresence?.coordinator;
  const livePendingRow = liveCoordinator ? (
    <button
      type="button"
      className={styles.livePendingSession}
      data-live-pending-session
      onClick={() =>
        handleLoadSession(
          liveCoordinator.sessionId,
          liveCoordinator.workspaceCwd,
        )
      }
    >
      {livePendingContent}
    </button>
  ) : livePresence ? (
    <div
      className={styles.livePendingSession}
      role="status"
      data-live-pending-session
    >
      {livePendingContent}
    </div>
  ) : null;

  const startRename = useCallback(
    (session: DaemonSessionSummary) => {
      if (!canRenameSession(session)) return;
      const identity = getIdentityForSession(session);
      if (busySessionIdsRef.current.has(identity)) return;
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
    }
  }, [selectionMode]);

  useEffect(() => {
    if (
      !actionSheetTarget ||
      actionSheetTarget.standalone ||
      actionSheetTarget.recent?.isStandalone
    ) {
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

  const prevMobileOpenRef = useRef(Boolean(mobileOpen));
  useEffect(() => {
    if (prevMobileOpenRef.current && !mobileOpen) {
      closeActionSheet();
    }
    prevMobileOpenRef.current = Boolean(mobileOpen);
  }, [closeActionSheet, mobileOpen]);

  const handleBindPrFromMenu = useCallback((session: DaemonSessionSummary) => {
    setBindPrError(undefined);
    // A write left in flight by a dismissed dialog must not render the newly
    // opened form dead; invalidate it and reset the flag for the new request.
    bindPrRequestRef.current++;
    setBindPrSubmitting(false);
    setBindPrCandidate(session);
  }, []);

  // Supplementary PR registration — mirrors saveRename's workspace routing
  // (current session → own session actions; other sessions → the owning
  // workspace's metadata route; cwd-less rows → the global route). Unlike
  // saveRename there is no standalone branch: standalone rows (including
  // recents rows) never show the item, since their metadata route only
  // accepts displayName.
  // A monotonically increasing request token scopes the submitting flag and
  // the settle-time writes to the request that owns them. Closing or reopening
  // the dialog bumps it, so a write left in flight by a dismissed dialog can
  // neither render a newly opened form dead nor close/error it when it settles
  // (even if the same session is reopened). The catalog refresh still runs:
  // the binding was persisted regardless of the dialog's fate.
  const bindPrRequestRef = useRef(0);
  const submitBindPr = useCallback(
    (pr: BindSessionPrPayload) => {
      const session = bindPrCandidate;
      if (!session || bindPrSubmitting) return;
      const request = ++bindPrRequestRef.current;
      const sessionId = session.sessionId;
      const workspaceCwd = getSessionWorkspaceCwd(session);
      setBindPrSubmitting(true);
      setBindPrError(undefined);
      const bind = isCurrentSession(session)
        ? actions.bindSessionPr(pr)
        : workspaceCwd
          ? workspace.client
              .workspaceByCwd(workspaceCwd)
              .updateSessionMetadata(sessionId, { pr })
          : workspace.client.updateSessionMetadata(sessionId, { pr });
      bind
        .then(() => {
          if (workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          bumpWorkspaceReload();
          if (bindPrRequestRef.current !== request) return;
          setBindPrCandidate(null);
          setBindPrSubmitting(false);
        })
        .catch((err: unknown) => {
          if (workspaceCwd) {
            sessionCatalogController.refreshWorkspace(workspaceCwd);
          }
          // Only surface the error on the still-open dialog; if the user
          // dismissed it mid-write the failure is dropped (they cancelled).
          if (bindPrRequestRef.current !== request) return;
          setBindPrError(
            err instanceof Error
              ? `${t('sessionsOverview.bindPrFailed')}: ${err.message}`
              : t('sessionsOverview.bindPrFailed'),
          );
          setBindPrSubmitting(false);
        });
    },
    [
      actions,
      bindPrCandidate,
      bindPrSubmitting,
      bumpWorkspaceReload,
      getSessionWorkspaceCwd,
      isCurrentSession,
      sessionCatalogController,
      t,
      workspace.client,
    ],
  );
  const getSessionPrRefreshAction = useSessionPrRefreshFactory({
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
    // frame clears `connection.sessionId` before the delete resolves, so this
    // is the last point where the attachment is still readable (#12619).
    const attachedSessionId = isCurrentSession(deleteCandidate)
      ? sessionId
      : undefined;
    const scope = resolveSessionWorkspaceScope(deleteCandidate);
    const isArchived = Boolean(deleteCandidate.isArchived);
    const removeSession =
      scope.kind === 'locked' || scope.kind === 'restricted'
        ? async (id: string) => {
            const invalidateDeleted = generatedUiOwner?.captureSessionDeletion(
              scope.cwd,
            );
            const result = await workspace.client
              .workspaceByCwd(scope.cwd)
              .deleteSessionsData([id]);
            invalidateDeleted?.([...result.removed, ...result.notFound]);
            const itemError = result.errors.find(
              (entry) => entry.sessionId === id,
            );
            if (itemError) throw new Error(itemError.error);
          }
        : scope.kind === 'primary'
          ? isArchived
            ? deleteArchivedSession
            : deleteSession
          : undefined;
    setDeleteCandidate(null);
    closeActionSheet(sessionIdentity);
    if (!removeSession) return;
    if (busySessionIdsRef.current.has(sessionIdentity)) return;
    setSessionBusy(sessionId, true, deleteCandidate.workspaceCwd);
    removeSession(sessionId)
      .then(() => {
        if (isArchived) removeArchivedExtraSession(sessionIdentity);
        onSessionsDeleted?.([sessionId], { attachedSessionId });
        bumpWorkspaceReload();
      })
      .catch((err: unknown) => onError(err, t('sidebar.deleteFailed')))
      .finally(() => {
        const workspaceCwd =
          deleteCandidate.workspaceCwd ?? primaryWorkspaceCwd;
        if (scope.kind !== 'primary' && workspaceCwd) {
          sessionCatalogController.refreshWorkspace(workspaceCwd);
        }
        setSessionBusy(sessionId, false, deleteCandidate.workspaceCwd);
      });
  }, [
    bumpWorkspaceReload,
    canDeleteSession,
    closeActionSheet,
    deleteArchivedSession,
    deleteCandidate,
    deleteSession,
    generatedUiOwner,
    getIdentityForSession,
    isCurrentSession,
    onError,
    onSessionsDeleted,
    primaryWorkspaceCwd,
    removeArchivedExtraSession,
    resolveSessionWorkspaceScope,
    sessionCatalogController,
    setSessionBusy,
    t,
    workspace.client,
  ]);

  const handleRenameFromMenu = useCallback(
    (session: DaemonSessionSummary) => {
      renameFocusSuppressRef.current = true;
      startRename(session);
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
            }
          } else if (scope.kind === 'primary') {
            await archiveSession(sessionId);
          } else {
            return;
          }
        } catch (err) {
          onError(err, t('sidebar.archiveFailed'));
        } finally {
          bumpWorkspaceReload();
          const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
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
  const deletableSelected = useMemo(
    () =>
      [...selectedSessions.values()].filter(
        (session) =>
          canBulkDeleteSession(session) &&
          !busySessionIds.has(getIdentityForSession(session)),
      ),
    [
      busySessionIds,
      canBulkDeleteSession,
      getIdentityForSession,
      selectedSessions,
    ],
  );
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
  const requestBulkDelete = useCallback(() => {
    if (bulkWorking || deletableSelected.length === 0) return;
    const snapshot = deletableSelected.map((session) =>
      Object.freeze({ ...session }),
    );
    setBulkDeleteCandidate({
      sessions: snapshot,
      skippedCount: Math.max(0, selectedSessions.size - snapshot.length),
    });
  }, [bulkWorking, deletableSelected, selectedSessions.size]);
  const confirmBulkDelete = useCallback(async () => {
    if (!bulkDeleteCandidate || bulkWorking) return;
    const generation = selectionGeneration.current;
    const candidate = bulkDeleteCandidate;
    setBulkDeleteCandidate(null);
    setBulkWorking(true);

    const latestCatalogByIdentity = new Map<string, DaemonSessionSummary>();
    for (const item of pinnedSessions) {
      latestCatalogByIdentity.set(getIdentityForSession(item), item);
    }
    for (const item of sessions) {
      latestCatalogByIdentity.set(getIdentityForSession(item), item);
    }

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

    if (confirmTimeDropped > 0) {
      onError(
        new Error(
          t('sidebar.bulkDeleteSkippedNote', { count: confirmTimeDropped }),
        ),
        t('sidebar.deleteFailed'),
      );
    }

    const succeededIdentities = new Set<string>();
    for (const { scope, entries } of groups.values()) {
      if (generation !== selectionGeneration.current) break;
      const client =
        scope.kind === 'primary'
          ? workspace.client
          : workspace.client.workspaceByCwd(scope.cwd);
      for (
        let offset = 0;
        offset < entries.length;
        offset += SESSION_ARCHIVE_BATCH_SIZE
      ) {
        if (generation !== selectionGeneration.current) break;
        const batch = entries.slice(
          offset,
          offset + SESSION_ARCHIVE_BATCH_SIZE,
        );
        const batchIds = batch.map((entry) => entry.session.sessionId);
        // Capture before issuing the delete because the daemon's terminal
        // `session_closed` frame clears `connection.sessionId` before the HTTP
        // response arrives (#12619).
        const attachedSessionId = batch.find((entry) =>
          isCurrentSession(entry.session),
        )?.session.sessionId;
        for (const entry of batch) {
          setSessionBusy(
            entry.session.sessionId,
            true,
            entry.session.workspaceCwd,
          );
        }
        try {
          const invalidateDeleted = generatedUiOwner?.captureSessionDeletion(
            scope.cwd,
          );
          const result = await client.deleteSessionsData(batchIds, {
            requireIdle: true,
          });
          invalidateDeleted?.([...result.removed, ...result.notFound]);
          if (result.errors.length > 0) {
            onError(
              new Error(result.errors[0]!.error),
              t('sidebar.deleteFailed'),
            );
          }
          const completedIds = new Set([...result.removed, ...result.notFound]);
          const deletedIds: string[] = [];
          for (const entry of batch) {
            const id = entry.session.sessionId;
            if (!completedIds.has(id)) continue;
            deletedIds.push(id);
            succeededIdentities.add(entry.identity);
          }
          if (deletedIds.length > 0) {
            onSessionsDeleted?.(deletedIds, {
              attachedSessionId:
                attachedSessionId && deletedIds.includes(attachedSessionId)
                  ? attachedSessionId
                  : undefined,
            });
          }
        } catch (err) {
          onError(err, t('sidebar.deleteFailed'));
        } finally {
          bumpWorkspaceReload();
          sessionCatalogController.refreshWorkspace(scope.cwd);
          for (const entry of batch) {
            setSessionBusy(
              entry.session.sessionId,
              false,
              entry.session.workspaceCwd,
            );
          }
        }
      }
    }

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
    exitSelection,
    generatedUiOwner,
    getIdentityForSession,
    isCurrentSession,
    onError,
    onSessionsDeleted,
    pinnedSessions,
    resolveSessionWorkspaceScope,
    sessionCatalogController,
    sessions,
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
            } else {
              succeeded = true;
            }
          } else if (scope.kind === 'primary') {
            await unarchiveSession(sessionId);
            succeeded = true;
          } else {
            return;
          }
          if (succeeded) {
            removeArchivedExtraSession(sessionIdentity);
          }
        } catch (err) {
          onError(err, t('sidebar.unarchiveFailed'));
        } finally {
          bumpWorkspaceReload();
          const workspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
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
      removeArchivedExtraSession,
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
      groupMenuOpeningRef.current = true;
      let groupCount = 0;
      try {
        const sessionActions = getSessionWorkspaceActions(session);
        if (!sessionActions) return;
        const catalog = await sessionActions.listSessionGroups();
        if (requestId !== groupMenuRequestRef.current) return;
        if (!canOrganizeSession(session, 'group')) return;
        setMenuGroups(catalog.groups);
        setColorOptions(catalog.colorOptions);
        groupCount = catalog.groups.length;
      } catch (err) {
        if (requestId === groupMenuRequestRef.current) {
          onError(err, t('sidebar.groupsLoadFailed'));
        }
        return;
      } finally {
        if (requestId === groupMenuRequestRef.current) {
          groupMenuOpeningRef.current = false;
        }
      }
      // The More trigger keeps the session row alive after the parent menu closes.
      if (returnFocus ? !returnFocus.isConnected : !anchorEl.isConnected)
        return;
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
      invalidateGroupCatalogRequests,
      onError,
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

  const sourceScopedSessions = useMemo(
    () =>
      sessions
        .map(applyOptimisticPin)
        .filter((session) =>
          matchesSessionSource(session, selectedSessionSource),
        ),
    [applyOptimisticPin, selectedSessionSource, sessions],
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
    if (organizationEnabled || sessionSort !== 'updatedAt') {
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
    sourceScopedSessions,
    selectedSessionSource,
  ]);

  const isSessionUnread = useCallback(
    (s: DaemonSessionSummary) =>
      !isCurrentSession(s) && completedUnreadIds.has(getIdentityForSession(s)),
    [completedUnreadIds, getIdentityForSession, isCurrentSession],
  );
  const {
    tree: sessionTree,
    primaryActiveSessionId,
    activeSessionIdFor,
  } = useSidebarSessionTree({
    storageId: primaryWorkspaceExpansionId,
    sessions: sourceScopedSessions,
    connection,
    primaryWorkspaceCwd,
    isSessionUnread,
  });
  const channelCatalogLoaded = channelCatalogData !== undefined;
  const channelSessionSections = useMemo(
    () =>
      selectedSessionSource === 'channel' && channelCatalogLoaded
        ? groupSessionsByChannelType(
            filteredSessions,
            channelTypeCatalog,
            channelInstances,
            t('sidebar.channelType.other'),
          )
        : null,
    [
      channelCatalogLoaded,
      channelInstances,
      channelTypeCatalog,
      filteredSessions,
      selectedSessionSource,
      t,
    ],
  );

  const sessionSections = useMemo<SessionSection[]>(() => {
    const { colorSections, remainingSessions } = partitionSessionsByColor(
      sourceScopedSessions,
      organizationEnabled,
    );
    const validGroupIds = new Set(groups.map((group) => group.id));
    const sessionsByGroupId = new Map<string, DaemonSessionSummary[]>();
    const scheduledTaskSections = new Map<
      string,
      ScheduledTaskSessionSection
    >();
    for (const group of groups) {
      sessionsByGroupId.set(group.id, []);
    }
    const recentSessions: DaemonSessionSummary[] = [];
    // Color partitioning and this pass both preserve catalog order, pinned rows
    // included. Pinned members still count in their color/group section even
    // when the rows are lifted into the Pinned section (#10391).
    for (const session of remainingSessions) {
      const groupSessions =
        session.groupId && validGroupIds.has(session.groupId)
          ? sessionsByGroupId.get(session.groupId)
          : undefined;
      if (groupSessions) {
        groupSessions.push(session);
        continue;
      }
      if (collectScheduledTaskSession(scheduledTaskSections, session)) {
        continue;
      }
      // On sources with a Pinned section, a pinned session without a
      // (renderable) group stays Pinned-section-only; it never spills into
      // Ungrouped. The channel source has no Pinned section, so its pinned
      // rows keep the normal Ungrouped bucket.
      if (session.isPinned && selectedSessionSource !== 'channel') {
        continue;
      }
      recentSessions.push(session);
    }
    const sections: SessionSection[] = [];
    // Color buckets first, in palette order; only render non-empty ones so the
    // sidebar never shows six empty color headers.
    for (const { id, color, sessions: colorSessions } of colorSections) {
      sections.push({
        id,
        kind: 'color',
        label: t(`sidebar.groupColor.${color}`),
        countLabel: String(colorSessions.length),
        color,
        sessions: colorSessions,
      });
    }
    // Named groups next, kept visible even when empty.
    for (const group of groups) {
      const groupSessions = sessionsByGroupId.get(group.id) ?? [];
      sections.push({
        id: `group:${group.id}`,
        kind: 'group',
        label: group.name,
        countLabel: String(groupSessions.length),
        color: group.color,
        group,
        sessions: groupSessions,
      });
    }
    for (const section of scheduledTaskSections.values()) {
      sections.push({ ...section, kind: 'scheduled-task' });
    }
    if (recentSessions.length > 0 && sections.length > 0) {
      sections.push({
        id: RECENT_SESSION_SECTION_ID,
        kind: 'recent',
        label: t('sidebar.groupUngrouped'),
        countLabel: String(recentSessions.length),
        sessions: recentSessions,
      });
    }
    return sections;
  }, [
    groups,
    organizationEnabled,
    sourceScopedSessions,
    selectedSessionSource,
    t,
  ]);

  useEffect(() => {
    const activeSections = channelSessionSections ?? sessionSections;
    if (selectedSessionSource === 'channel') {
      if (!channelCatalogLoaded) return;
      // The refetch for the new source retains the previous source's page
      // until it settles; wait for a page fetched for the channel source.
      if (settledSessionsSourceRef.current !== 'channel') return;
    } else {
      if (!sessionsCatalogReady) return;
      if (organizationEnabled && !groupsCatalogReady) return;
    }
    const unseenIds = activeSections
      .map((section) => section.id)
      .filter((id) => !knownSessionSectionIdsRef.current.has(id));
    const isInitialCatalog =
      awaitingInitialSessionCatalogBySourceRef.current[sessionSource];
    if (isInitialCatalog) {
      // An empty first catalog keeps the latch so the first real sections
      // still register as initial
      // — channel sessions are externally driven and can arrive while the
      // tab is open on an empty settle.
      if (activeSections.length === 0) return;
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
    channelSessionSections,
    organizationEnabled,
    selectedSessionSource,
    sessionSections,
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
    setCollapsedSessionSectionIds((current) => {
      const next = new Set(current);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  }, []);

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (collapsed || mobileOpen) return;
      event.preventDefault();
      resizeTeardownRef.current?.(true);
      // Suppress the width transition before measuring so a drag started
      // mid-animation measures the settled width, not an intermediate one.
      sidebarRef.current?.classList.add(styles.resizing);
      setIsResizing(true);
      const startX = event.clientX;
      const startWidth =
        sidebarRef.current?.getBoundingClientRect().width || sidebarWidth;
      // Collapse-by-drag restores the state width, never the measured one:
      // the rect can lag a running transition or sit under the container cap.
      const startStateWidth = sidebarWidth;
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      let collapsedByDrag = false;
      let teardown: (updateState: boolean) => void = () => undefined;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort; window listeners still handle drag.
      }
      function getRawWidth(clientX: number) {
        return startWidth + (isRtl ? startX - clientX : clientX - startX);
      }
      function restoreExpandedWidth() {
        const restoredWidth = clampSidebarWidth(
          startStateWidth,
          sidebarMinWidth,
        );
        setSidebarWidth(restoredWidth);
        writeSidebarWidth(restoredWidth);
      }
      function collapseFromDrag() {
        if (collapsedByDrag) return;
        collapsedByDrag = true;
        restoreExpandedWidth();
        teardown(true);
        onCollapsedChange(true);
      }
      function handlePointerMove(moveEvent: PointerEvent) {
        const rawWidth = getRawWidth(moveEvent.clientX);
        if (rawWidth <= SIDEBAR_COLLAPSE_DRAG_WIDTH) {
          collapseFromDrag();
          return;
        }
        setSidebarWidth(
          clampSidebarVisualWidth(
            rawWidth,
            sidebarMinWidth,
            containerWidth,
            railLayout,
          ),
        );
      }
      teardown = function resizeTeardown(updateState: boolean) {
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerCancel);
        resizeTeardownRef.current = null;
        if (updateState) {
          setIsResizing(false);
        }
      };
      function handlePointerUp(upEvent: PointerEvent) {
        // A press-release without movement is a click, not a drag. Persisting
        // here would store the container-capped rendered width over the user's
        // wider preference; pointer moves may also have clamped the state
        // width to that cap, so restore the pre-drag width in state as well.
        if (upEvent.clientX === startX) {
          setSidebarWidth(clampSidebarWidth(startStateWidth, sidebarMinWidth));
          teardown(true);
          return;
        }
        const rawWidth = getRawWidth(upEvent.clientX);
        if (rawWidth <= SIDEBAR_COLLAPSE_DRAG_WIDTH) {
          collapseFromDrag();
          return;
        }
        const nextWidth = clampSidebarVisualWidth(
          rawWidth,
          sidebarMinWidth,
          containerWidth,
          railLayout,
        );
        // A drag that ends past the container cap while the cap already
        // bound the start width could never move the visible edge. Storing
        // the capped width would let a temporarily narrow host shrink the
        // user's preference, so keep the pre-drag (window-capped) width.
        const dragMax = getSidebarDragMaxWidth(containerWidth, railLayout);
        const cappedByContainer =
          rawWidth >= dragMax && startStateWidth > nextWidth;
        // While the cap binds, the rendered edge cannot follow the pointer,
        // so the rect-based delta is container-scoped in *both* directions:
        // persisting it would overwrite the window-scoped preference with a
        // narrow value on an ordinary leftward jitter. Only remap tiny
        // pointer jitter (no intentional drag past the cap edge) onto the
        // stored preference; once the user drags meaningfully below the
        // container cap, persist the visible width they actually dragged to.
        const capBoundAtStart = startStateWidth > startWidth;
        const smallCapJitter =
          capBoundAtStart && Math.abs(rawWidth - startWidth) <= 8;
        const finalWidth = cappedByContainer
          ? clampSidebarWidth(startStateWidth, sidebarMinWidth)
          : smallCapJitter
            ? clampSidebarWidth(
                startStateWidth + (rawWidth - startWidth),
                sidebarMinWidth,
              )
            : nextWidth;
        setSidebarWidth(finalWidth);
        writeSidebarWidth(finalWidth);
        teardown(true);
      }
      function handlePointerCancel() {
        teardown(true);
      }
      resizeTeardownRef.current = teardown;
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp, { once: true });
      window.addEventListener('pointercancel', handlePointerCancel, {
        once: true,
      });
    },
    [
      collapsed,
      isRtl,
      mobileOpen,
      onCollapsedChange,
      railLayout,
      sidebarWidth,
      sidebarMinWidth,
      containerWidth,
    ],
  );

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
      isStandaloneRow: boolean,
    ): Array<{
      key: string;
      label: string;
      kind: 'open' | 'resume' | 'start';
      run: () => void;
    }> => {
      if (
        isStandaloneRow ||
        !sessionActionItems.has('bindPr') ||
        !autofixPrCtx
      ) {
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
              label: t('autofixPr.menu.openWatch', {
                number: pr.number,
                status: statusText,
              }),
              kind: 'open' as const,
              run: () => {
                void autofixPrCtx.openWatch(entry);
              },
            },
          ];
        }
        if (decision.kind === 'resume') {
          return [
            {
              key: `${index}:resume:${pr.url}`,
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

  const renderSessionRow = useCallback(
    (
      session: DaemonSessionSummary,
      options: {
        isArchived?: boolean;
        renameFormDisabled?: boolean;
        searchSnippet?: string | undefined;
        standalone?: StandaloneSessionRowAdapter;
        tree?: SessionTreeRenderOptions;
        recent?: {
          isCurrent: boolean;
          isStandalone: boolean;
          onOpen: () => void;
          onArchive?: () => void;
          actions: ReactNode;
        };
      } = {},
    ) => {
      const {
        isArchived = false,
        renameFormDisabled = false,
        searchSnippet,
        standalone,
        tree,
        recent,
      } = options;
      const sessionIdentity = getIdentityForSession(session);
      const liveStarting =
        livePresence?.state === 'starting' &&
        (livePresence.coordinator?.sessionId === session.sessionId ||
          (livePresence.callId !== undefined &&
            session.sourceId === `realtime_voice:${livePresence.callId}`));
      const label = getSessionLabel(session, t('sidebar.untitledSession'));
      const stamp =
        (sessionSort === 'recencyAt' && !session.isArchived
          ? session.recencyAt
          : session.updatedAt) || session.createdAt;
      // Rows stay text-only; the precise date lives in the hover popover.
      const time = stamp ? formatDateTime(stamp) : '';
      const busy = standalone?.busy || busySessionIds.has(sessionIdentity);
      const exporting =
        standalone?.busy || exportingSessionIds.has(sessionIdentity);
      const completedUnread =
        !isCurrentSession(session) && completedUnreadIds.has(sessionIdentity);
      // Pinned group members also render in the Pinned section; callers
      // suppress the rename form on the duplicate row so only one input can
      // mount — a rival input's autofocus would blur this one and its blur
      // handler would cancel the rename.
      const isEditing =
        !standalone &&
        !recent &&
        !renameFormDisabled &&
        editingSessionIdentity === sessionIdentity;
      const gitIcon = session.branch ? (
        <GitBranchIcon aria-label={session.branch.name} />
      ) : null;
      const scheduledTaskMarker = isScheduledTaskSession(session) ? (
        <span
          className={styles.sessionSourceIcon}
          data-web-shell-scheduled-task-session
        >
          <CalendarClockIcon aria-label={t('sidebar.scheduledTasks')} />
        </span>
      ) : null;
      const prBadge = (
        <SessionPrBadge
          prs={session.prs ?? []}
          sessionId={session.sessionId}
          compact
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
      // The badge is a click target of its own right before the meta slot, so
      // its row keeps the slot at the hover actions' width instead of growing
      // it on hover — growing slid `#N` left and put Pin where it had been.
      const reserveActionsWidth =
        orderSessionPrsForDisplay(session.prs ?? []).length > 0 ||
        hasGoalMarker ||
        Boolean(tree && tree.childCount > 0);
      const resolvedCwd =
        nonEmptyCwd(getSessionWorkspaceCwd(session)) ?? session.workspaceCwd;
      const detailsReadOnly =
        Boolean(standalone) ||
        Boolean(recent?.isStandalone) ||
        resolveSessionWorkspaceScope(session).kind === 'untrusted';
      const withDetails = (row: ReactElement) => (
        <Fragment key={sessionIdentity}>
          {sessionActionItems.has('details') ? (
            <SessionDetailsTooltip
              session={{
                ...session,
                ...(isArchived ? { isArchived: true } : {}),
                workspaceCwd: resolvedCwd,
              }}
              workspaceLabel={
                standalone || recent?.isStandalone
                  ? t('sidebar.noWorkspace')
                  : undefined
              }
              parentSession={getParentSessionDetails(
                session,
                resolvedCwd,
                detailsReadOnly,
              )}
              childSessionCount={tree?.childCount || undefined}
              label={label}
              time={time}
              completedUnread={completedUnread}
              onRefreshPr={getSessionPrRefreshAction(session, {
                standalone:
                  Boolean(standalone) || Boolean(recent?.isStandalone),
              })}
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
            >
              {row}
            </SessionDetailsTooltip>
          ) : (
            row
          )}
        </Fragment>
      );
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
        return withDetails(
          <div
            className={cx(
              styles.sessionRow,
              styles.archivedRow,
              styles.archivedCardRow,
              busy && styles.busySession,
            )}
            onMouseEnter={(event) =>
              measureSessionTitleScroll(event.currentTarget)
            }
          >
            {isEditing ? (
              <div className={styles.archivedCardTitle}>
                <SessionRenameEditor
                  label={label}
                  initialName={
                    renameDraftsRef.current.get(sessionIdentity) ?? label
                  }
                  onDraftChange={(value) => {
                    renameDraftsRef.current.set(sessionIdentity, value);
                  }}
                  onCommit={saveRename}
                  onCancel={cancelRename}
                />
              </div>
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
                <span className={styles.sessionGitIcon}>{gitIcon}</span>
              )}
            </div>
            {archivedTimestamp && archivedTime && (
              <time
                className={styles.archivedCardTime}
                dateTime={archivedTimestamp.iso}
                title={formatDateTime(archivedTimestamp.iso)}
              >
                {archivedTime}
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
                    disabled={exporting}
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
                            disabled={busy}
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
                            disabled={busy}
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
                    disabled={busy}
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

      if (selectionMode && !standalone && !recent?.isStandalone) {
        const checked = selectedSessions.has(sessionIdentity);
        const disabled = busy || bulkWorking || !isSessionSelectable(session);
        return (
          <SelectableSessionRow
            key={sessionIdentity}
            session={session}
            identity={sessionIdentity}
            checked={checked}
            disabled={disabled}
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

      const isCurrent =
        recent?.isCurrent ?? standalone?.active ?? isCurrentSession(session);
      const rowIdentity =
        standalone || recent?.isStandalone
          ? JSON.stringify(['standalone', session.sessionId])
          : sessionIdentity;
      const isSelected =
        currentSessionActive &&
        isCurrent &&
        (selectedSessionRow?.identity === rowIdentity &&
        (!selectedSessionRow.recent ||
          visibleRecentRowKeys.has(
            JSON.stringify([
              standalone || recent?.isStandalone
                ? undefined
                : getSessionWorkspaceCwd(session),
              session.sessionId,
            ]),
          ))
          ? selectedSessionRow.recent === Boolean(recent)
          : !recent);
      const openRow = () => {
        setPendingRecentCreation(null);
        setSelectedSessionRow({
          identity: rowIdentity,
          recent: Boolean(recent),
        });
        if (
          isCurrent &&
          !connection.error &&
          (standalone || recent?.isStandalone)
        ) {
          onSelectCurrentSession?.();
        } else if (recent) recent.onOpen();
        else if (standalone) standalone.onOpen();
        else
          handleLoadSession(
            session.sessionId,
            session.workspaceCwd,
            session.artifactCount,
          );
      };
      const sessionWorkActive =
        !session.hasActivePrompt && session.activeWorkState === 'active';
      // Archiving closes the live session daemon-side, which would end the
      // running work; keep the action visible but inert while it runs.
      const running = hasLiveWork(session);
      const backgroundRunning =
        !session.hasActivePrompt && session.hasRunningBackgroundTasks;
      // The status dot is prompt-gated, so a turn in flight hides the background
      // dot. The busy marker must not be: it is the only place left that can
      // still say this row is running background work.
      const backgroundTasks = session.hasRunningBackgroundTasks === true;
      const busyLabel = backgroundRunning
        ? t('background.running')
        : sessionWorkActive
          ? t('sidebar.activeWork')
          : t('sidebar.running');
      const needsUserInput =
        !session.isWaitingForPermission && session.isWaitingForUserQuestion;
      const attention = session.isWaitingForPermission
        ? {
            full: t('sidebar.waitingForApproval'),
            short: t('sidebar.waitingForApprovalShort'),
          }
        : needsUserInput
          ? {
              full: t('sidebar.userInputNeeded'),
              short: t('sidebar.userInputNeededShort'),
            }
          : null;
      // Persisted cut-off hint: only while nothing live owns the turn, so a
      // running or attention session never shows it. backgroundTurn is
      // checked alongside backgroundRunning because a notification turn can
      // ride it without a running background task.
      const needsContinuation =
        session.needsContinuation === true &&
        !running &&
        !backgroundRunning &&
        !session.backgroundTurn &&
        !attention;
      const showPin = !standalone && canOrganizeSession(session, 'pin');
      const showArchive = standalone
        ? sessionActionItems.has('archive') && Boolean(standalone.onArchive)
        : session.sourceType !== 'qwen-live' &&
          sessionActionItems.has('archive') &&
          canMutateSessionArchive(session);
      const showRename = standalone
        ? sessionActionItems.has('rename')
        : canRenameSession(session);
      // PR binding gates on the metadata-mutation capability and its own
      // `bindPr` item (not rename's); standalone sessions — including recents
      // rows, where the `standalone` adapter param is undefined — are excluded
      // because their metadata route only accepts displayName.
      const showBindPr =
        !standalone &&
        !recent?.isStandalone &&
        sessionActionItems.has('bindPr') &&
        canMutateSessionMetadata(session);
      const autofixMenuActions = buildAutofixMenuActions(
        session,
        Boolean(standalone) || Boolean(recent?.isStandalone),
      );
      const showAutofixPr = autofixMenuActions.length > 0;
      const activeExportScope = getActiveExportScope(session);
      const showExport = standalone
        ? sessionActionItems.has('export')
        : sessionActionItems.has('export') && Boolean(activeExportScope);
      const showDelete = standalone
        ? sessionActionItems.has('delete')
        : canShowDeleteSession(session);
      // `showDelete` already applied the workspace-scope gate — standalone rows
      // bypass it on purpose — so the disabled state only carries #12619's rule:
      // the session this client is attached to is deletable once it goes idle.
      // The no-workspace row is the exception: its delete route answers
      // `session_busy` while this tab is still attached, so offering it would be
      // a button that can never succeed. Keep it disabled until the user opens
      // another chat (leaving first, then deleting, is tracked separately).
      const currentStandalone = Boolean(standalone?.active);
      // The attached session is only deletable once nothing runs (#12619).
      // Background work additionally blocks any row: the delete route has no
      // idle guard, so confirming would kill work the row says is running,
      // and the Session Overview card already refuses the same session.
      const deleteBlocked = sessionBlocksDelete(session, isCurrent);
      const deleteDisabled = busy || currentStandalone || deleteBlocked;
      const deleteDisabledTitle = currentStandalone
        ? t('sidebar.currentStandaloneDeleteDisabled')
        : isCurrent && running
          ? t('sidebar.currentDeleteDisabled')
          : deleteBlocked
            ? t('sidebar.deleteRunningDisabled')
            : undefined;
      const showGroup = !standalone && canOrganizeSession(session, 'group');
      const showMove =
        !standalone &&
        !recent?.isStandalone &&
        !isArchived &&
        getMoveTargets(session).length > 0;
      // Archived sessions cannot load into a split pane (they leave an empty
      // pane), so the sidebar withholds the split action for them.
      const showSplit =
        !standalone &&
        !isArchived &&
        isWebShellSessionSource(session.sourceType) &&
        canOpenSplitView &&
        Boolean(onAddSessionToSplitView) &&
        sessionActionItems.has('split') &&
        canUseWorkspaceQualifiedActions(resolveSessionWorkspaceScope(session));
      const splitAtCapacity =
        (splitSessionIds?.length ?? 0) >= MAX_SPLIT_PANES &&
        !splitSessionIds?.includes(session.sessionId);
      // A pane that is already in the open split: adding it again is a
      // no-op, so offer the same disabled treatment as the capacity case.
      const splitAlreadyOpen = Boolean(
        splitSessionIds?.includes(session.sessionId),
      );
      // Current session with the split closed: the click would seed a
      // one-pane split of the session being viewed — a dead end, so disable
      // it like the archive sibling does for the current session. While the
      // split is open (splitSessionIds set), appending the current session
      // is a legitimate add and stays enabled.
      const splitCurrentDisabled = isCurrent && !splitSessionIds;
      const inlineActionCount =
        Number(showPin && inlineActionItems.has('pin')) +
        Number(showRename && inlineActionItems.has('rename')) +
        Number(showExport && inlineActionItems.has('export')) +
        Number(showDelete && inlineActionItems.has('delete'));
      const showMoreActions =
        showSplit ||
        (showPin && !inlineActionItems.has('pin')) ||
        showArchive ||
        (showRename && !inlineActionItems.has('rename')) ||
        showBindPr ||
        showAutofixPr ||
        showGroup ||
        showMove ||
        (showExport && !inlineActionItems.has('export')) ||
        (showDelete && !inlineActionItems.has('delete'));
      const showDefaultActions =
        !recent &&
        (showSplit ||
          showPin ||
          showArchive ||
          showRename ||
          showBindPr ||
          showAutofixPr ||
          showExport ||
          showDelete ||
          showGroup ||
          showMove);
      const sessionActionCount = recent
        ? isTouchActions
          ? 1
          : 2
        : inlineActionCount + Number(showMoreActions);
      const touchRecentHasActions =
        Boolean(recent) &&
        (sessionActionItems.has('pin') ||
          sessionActionItems.has('archive') ||
          sessionActionItems.has('details'));
      const touchDefaultHasActions =
        !recent && (showDefaultActions || sessionActionItems.has('details'));
      const touchActionSheetAvailable =
        touchRecentHasActions || touchDefaultHasActions;
      const openRowActionSheet = (triggerEl?: HTMLElement | null) => {
        invalidateGroupCatalogRequests();
        setActionSheetTarget({
          session,
          identity: sessionIdentity,
          standalone,
          recent: recent
            ? {
                isCurrent: recent.isCurrent,
                isStandalone: recent.isStandalone,
                onArchive: () => recent.onArchive?.(),
              }
            : undefined,
          workspaceLabel:
            standalone || recent?.isStandalone
              ? t('sidebar.noWorkspace')
              : undefined,
          childSessionCount: tree?.childCount || undefined,
          returnFocusEl: triggerEl ?? null,
        });
      };
      return withDetails(
        <SessionRowContainer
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
            styles.sessionRow,
            tree && tree.depth > 0 && styles.sessionTreeRow,
            isSelected && styles.currentSession,
            session.isPinned && styles.pinnedSession,
            running && !backgroundRunning && styles.runningSession,
            busy && styles.busySession,
          )}
          data-session-tree-depth={tree ? tree.depth : undefined}
          data-session-tree-last-child={tree?.isLastChild ? 'true' : undefined}
          onMouseEnter={(event) =>
            measureSessionTitleScroll(event.currentTarget)
          }
          onFocus={(event) => measureSessionTitleScroll(event.currentTarget)}
          role="button"
          tabIndex={0}
          aria-current={isSelected ? 'page' : undefined}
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
        >
          <span className={styles.sessionStatusSlot}>
            {liveStarting ? (
              <LoaderCircleIcon
                className={styles.liveSessionSpinner}
                aria-label={t('live.state.starting')}
                data-live-starting-session
              />
            ) : null}
            {!liveStarting && completedUnread && !backgroundRunning ? (
              <span
                className={styles.sessionStatusDot}
                data-web-shell-session-completed-unread
                aria-hidden="true"
              />
            ) : null}
            {!liveStarting && backgroundRunning && (
              <span
                className={cx(
                  styles.sessionStatusDot,
                  styles.sessionBackgroundRunning,
                )}
                data-web-shell-session-background-running
                role="img"
                aria-label={t('background.running')}
                title={t('background.running')}
              />
            )}
            {!liveStarting && session.hasActivePrompt && !completedUnread ? (
              <span
                className={cx(
                  styles.sessionStatusDot,
                  styles.sessionStatusDotRunning,
                )}
                data-web-shell-session-running
                aria-hidden="true"
              />
            ) : !liveStarting &&
              sessionWorkActive &&
              !completedUnread &&
              !backgroundRunning ? (
              <span
                className={cx(
                  styles.sessionStatusDot,
                  styles.sessionStatusDotRunning,
                )}
                data-web-shell-session-active-work
                aria-hidden="true"
              />
            ) : null}
          </span>
          {isEditing && showRename ? (
            <SessionRenameEditor
              label={label}
              initialName={
                renameDraftsRef.current.get(sessionIdentity) ?? label
              }
              onDraftChange={(value) => {
                renameDraftsRef.current.set(sessionIdentity, value);
              }}
              onCommit={saveRename}
              onCancel={cancelRename}
            />
          ) : (
            <>
              <span className={styles.sessionText} data-web-shell-session-title>
                <span className={styles.sessionTextInner}>{label}</span>
                {searchSnippet && (
                  <span className={styles.sessionSearchSnippet}>
                    {searchSnippet}
                  </span>
                )}
              </span>
              <SessionTreeToggleButton
                tree={tree}
                className={styles.sessionTreeToggle}
                dotClassName={styles.sessionTreeCountBadgeDot}
              />
              {prBadge}
              {hasGoalMarker && session.goal && (
                <SessionGoalMarker goal={session.goal} onOpen={openRow} />
              )}
              <div
                className={cx(
                  styles.sessionMetaSlot,
                  reserveActionsWidth && styles.sessionMetaSlotReserved,
                )}
                // Always set, so a row without actions does not grow to the
                // stylesheet's fallback width on hover.
                style={
                  {
                    '--session-actions-width': `${
                      useActionSheet
                        ? Number(touchActionSheetAvailable) *
                          (isNarrowSidebar ? 26 : 36)
                        : sessionActionCount * 26
                    }px`,
                  } as CSSProperties
                }
              >
                {scheduledTaskMarker}
                {attention && (
                  <span
                    className={cx(
                      styles.sessionAttention,
                      needsUserInput && styles.sessionAttentionUserInput,
                    )}
                    aria-label={attention.full}
                  >
                    {attention.short}
                  </span>
                )}
                {needsContinuation && (
                  <span
                    className={styles.sessionContinuation}
                    aria-label={t('sidebar.continuationNeeded')}
                    data-web-shell-session-continuation
                  >
                    {t('sidebar.continuationNeededShort')}
                  </span>
                )}
                {running ? (
                  <span
                    className={cx(
                      styles.sessionLoading,
                      backgroundTasks && styles.sessionLoadingBackground,
                    )}
                    // Stay unnamed only while the status dot is actually
                    // rendered to carry the name: repeating it would make the
                    // row announce it twice, and a live-starting row swaps the
                    // dot for its own spinner, leaving this as the carrier.
                    aria-label={
                      backgroundRunning && !liveStarting ? undefined : busyLabel
                    }
                    title={
                      backgroundTasks && !backgroundRunning
                        ? `${busyLabel} · ${t('background.running')}`
                        : undefined
                    }
                  />
                ) : !attention && !needsContinuation && gitIcon ? (
                  <span className={styles.sessionGitIcon}>{gitIcon}</span>
                ) : null}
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
                        actionSheetTarget?.identity === sessionIdentity
                      }
                      onClick={(event) =>
                        openRowActionSheet(event.currentTarget)
                      }
                    >
                      <EllipsisVerticalIcon />
                    </button>
                  </div>
                )}
                {/* Recent keeps its desktop buttons and uses the Action Sheet on touch. */}
                {!useActionSheet && recent && (
                  <div
                    className={styles.sessionActions}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    {recent.actions}
                  </div>
                )}
                {!useActionSheet && showDefaultActions && (
                  <div
                    className={styles.sessionActions}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    {(() => {
                      const inlineActions: Array<{
                        key: WebShellSidebarSessionInlineActionItem;
                        icon?: ReactNode;
                        label: string;
                        disabled?: boolean;
                        title?: string;
                        active?: boolean;
                        destructive?: boolean;
                        visible: boolean;
                        onClick: () => void;
                      }> = [
                        {
                          key: 'pin',
                          icon: <PinIcon size={16} strokeWidth={1.2} />,
                          label: session.isPinned
                            ? t('sidebar.unpin')
                            : t('sidebar.pin'),
                          disabled: busy,
                          active: session.isPinned,
                          visible: showPin && inlineActionItems.has('pin'),
                          onClick: () => handleTogglePin(session),
                        },
                        {
                          key: 'rename',
                          icon: <PencilIcon size={16} strokeWidth={1.2} />,
                          label: t('sidebar.rename'),
                          disabled: busy,
                          visible:
                            showRename && inlineActionItems.has('rename'),
                          onClick: () => {
                            if (standalone) standalone.onRename();
                            else handleRenameFromMenu(session);
                          },
                        },
                        {
                          key: 'export',
                          icon: <DownloadIcon size={16} strokeWidth={1.2} />,
                          label: t('sidebar.export'),
                          disabled: exporting,
                          visible:
                            showExport && inlineActionItems.has('export'),
                          onClick: () => {
                            if (standalone) standalone.onExport();
                            else handleExportSession(session);
                          },
                        },
                        {
                          key: 'delete',
                          icon: <Trash2Icon size={16} strokeWidth={1.2} />,
                          label: t('sidebar.delete'),
                          disabled: deleteDisabled,
                          destructive: true,
                          title: deleteDisabledTitle,
                          visible:
                            showDelete && inlineActionItems.has('delete'),
                          onClick: () => {
                            if (standalone) standalone.onDelete();
                            else handleDeleteSession(session);
                          },
                        },
                      ];
                      return inlineActions
                        .filter((a) => a.visible)
                        .map((action) => (
                          <button
                            key={action.key}
                            className={cx(
                              styles.sessionActionButton,
                              action.active && styles.activeSessionActionButton,
                            )}
                            type="button"
                            disabled={action.disabled}
                            aria-label={action.label}
                            title={action.title ?? action.label}
                            onClick={action.onClick}
                            style={
                              action.destructive && !action.disabled
                                ? {
                                    color: 'var(--destructive, #dc2626)',
                                  }
                                : undefined
                            }
                          >
                            {action.icon ?? (
                              <span style={{ fontSize: 12 }}>
                                {action.label}
                              </span>
                            )}
                          </button>
                        ));
                    })()}
                    {showMoreActions ? (
                      <SessionMenu onOpenChange={handleSessionMenuOpenChange}>
                        <DropdownMenuTrigger asChild>
                          <button
                            onFocus={(event) => {
                              groupMenuTriggerRef.current = event.currentTarget;
                            }}
                            onPointerDown={(event) => {
                              groupMenuTriggerRef.current = event.currentTarget;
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
                              groupMenuTriggerRef.current = event.currentTarget;
                            }}
                            className={styles.sessionActionButton}
                            type="button"
                            aria-label={t('sidebar.moreActions')}
                            title={t('sidebar.moreActions')}
                          >
                            <EllipsisVerticalIcon />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          className="w-auto min-w-40"
                          style={SESSION_MENU_PORTAL_STYLE}
                          onPointerDownOutside={
                            handleSessionMenuPointerDownOutside
                          }
                          onCloseAutoFocus={handleSessionMenuCloseAutoFocus}
                        >
                          <DropdownMenuGroup>
                            {showSplit && (
                              <DropdownMenuItem
                                disabled={
                                  busy ||
                                  splitAtCapacity ||
                                  splitAlreadyOpen ||
                                  splitCurrentDisabled
                                }
                                title={
                                  splitAtCapacity
                                    ? t('sidebar.splitAtCapacity', {
                                        max: MAX_SPLIT_PANES,
                                      })
                                    : splitAlreadyOpen
                                      ? t('sidebar.splitAlreadyOpen')
                                      : splitCurrentDisabled
                                        ? t('sidebar.splitCurrentDisabled')
                                        : undefined
                                }
                                onSelect={() =>
                                  onAddSessionToSplitView?.(session.sessionId)
                                }
                              >
                                <Columns2Icon />
                                {t('sidebar.addToSplitView')}
                              </DropdownMenuItem>
                            )}
                            {showPin && !inlineActionItems.has('pin') && (
                              <DropdownMenuItem
                                disabled={busy}
                                onSelect={() => handleTogglePin(session)}
                              >
                                <PinIcon />
                                {session.isPinned
                                  ? t('sidebar.unpin')
                                  : t('sidebar.pin')}
                              </DropdownMenuItem>
                            )}
                            {showArchive && (
                              <DropdownMenuItem
                                disabled={busy || isCurrent || running}
                                title={
                                  isCurrent
                                    ? t('sidebar.archiveCurrentDisabled')
                                    : running
                                      ? t('sidebar.archiveRunningDisabled')
                                      : undefined
                                }
                                onSelect={() => {
                                  if (standalone) standalone.onArchive?.();
                                  else handleArchive(session);
                                }}
                              >
                                <ArchiveIcon />
                                {t('sidebar.archive')}
                              </DropdownMenuItem>
                            )}
                            {showRename && !inlineActionItems.has('rename') && (
                              <DropdownMenuItem
                                disabled={busy}
                                onSelect={() => {
                                  if (standalone) standalone.onRename();
                                  else handleRenameFromMenu(session);
                                }}
                              >
                                <PencilIcon />
                                {t('sidebar.rename')}
                              </DropdownMenuItem>
                            )}
                            {showBindPr && (
                              <DropdownMenuItem
                                disabled={busy}
                                onSelect={() => handleBindPrFromMenu(session)}
                              >
                                <GitPullRequestIcon />
                                {t('sessionsOverview.bindPr')}
                              </DropdownMenuItem>
                            )}
                            {autofixMenuActions.map((action) => (
                              <DropdownMenuItem
                                key={action.key}
                                disabled={busy}
                                onSelect={action.run}
                              >
                                {action.kind === 'open' ? (
                                  <EyeIcon />
                                ) : action.kind === 'resume' ? (
                                  <RotateCwIcon />
                                ) : (
                                  <WrenchIcon />
                                )}
                                {action.label}
                              </DropdownMenuItem>
                            ))}
                            {showGroup && (
                              <DropdownMenuItem
                                disabled={busy}
                                onSelect={(event) =>
                                  openGroupMenuFromAnchor(
                                    event.currentTarget as HTMLElement,
                                    session,
                                  )
                                }
                              >
                                <FolderInputIcon />
                                {t('sidebar.sessionGroup')}
                              </DropdownMenuItem>
                            )}
                            {showMove && (
                              <DropdownMenuItem
                                disabled={busy || running}
                                title={
                                  running
                                    ? t('sidebar.moveRunningDisabled')
                                    : undefined
                                }
                                onSelect={() => {
                                  setMoveError(undefined);
                                  setMoveCandidate(session);
                                }}
                              >
                                <FolderSymlinkIcon />
                                {t('sidebar.moveToWorkspace')}
                              </DropdownMenuItem>
                            )}
                            {showExport && !inlineActionItems.has('export') && (
                              <DropdownMenuItem
                                disabled={exporting}
                                onSelect={() => {
                                  if (standalone) standalone.onExport();
                                  else handleExportSession(session);
                                }}
                              >
                                <DownloadIcon />
                                {t('sidebar.export')}
                              </DropdownMenuItem>
                            )}
                            {showDelete && !inlineActionItems.has('delete') && (
                              <DropdownMenuItem
                                variant="destructive"
                                disabled={deleteDisabled}
                                title={deleteDisabledTitle}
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
                    ) : null}
                  </div>
                )}
              </div>
            </>
          )}
        </SessionRowContainer>,
      );
    },
    [
      getMoveTargets,
      selectionMode,
      refreshSelectedSession,
      selectedSessions,
      bulkWorking,
      busySessionIds,
      canDeleteSession,
      canShowDeleteSession,
      canOrganizeSession,
      getSessionPrRefreshAction,
      isSessionSelectable,
      canRenameSession,
      canMutateSessionMetadata,
      canUnarchiveSession,
      canMutateSessionArchive,
      canOpenSplitView,
      canUseWorkspaceQualifiedActions,
      cancelRename,
      completedUnreadIds,
      editingSessionIdentity,
      exportingSessionIds,
      getArchivedExportWorkspaceCwd,
      getActiveExportScope,
      getIdentityForSession,
      getSessionWorkspaceCwd,
      handleArchive,
      handleBindPrFromMenu,
      handleDeleteSession,
      handleExportSession,
      handleLoadSession,
      handleRenameFromMenu,
      handleSessionMenuCloseAutoFocus,
      handleSessionMenuOpenChange,
      handleSessionMenuPointerDownOutside,
      handleTogglePin,
      handleUnarchive,
      isCurrentSession,
      selectedSessionRow,
      visibleRecentRowKeys,
      connection.error,
      onSelectCurrentSession,
      openGroupMenuFromAnchor,
      invalidateGroupCatalogRequests,
      currentSessionActive,
      onAddSessionToSplitView,
      resolveSessionWorkspaceScope,
      saveRename,
      sessionActionItems,
      inlineActionItems,
      isTouchActions,
      useActionSheet,
      isNarrowSidebar,
      actionSheetTarget?.identity,
      livePresence,
      startRename,
      splitSessionIds,
      effectiveArchivedSort,
      sessionSort,
      buildAutofixMenuActions,
      getParentSessionDetails,
      language,
      t,
    ],
  );

  // The Pinned section is not rendered in Live or Channels; a host check
  // that ignored that would let an off-screen Pinned row disable the reveal
  // guard for a row that is actually truncated.
  const pinnedSectionVisible = useMemo(
    () =>
      !liveView &&
      selectedSessionSource !== 'channel' &&
      pinnedSessions.length > 0,
    [liveView, pinnedSessions, selectedSessionSource],
  );
  // When the Pinned section hosts the editor, the row is already mounted
  // there and a catalog's copy is `renameFormDisabled`; expanding that
  // catalog would only add rows nobody is editing. Shared with the
  // WorkspaceSection prop below so both reveal paths use one rule.
  const pinnedSectionHostsEditing = useMemo(
    () =>
      pinnedSectionVisible &&
      editingSessionIdentity !== null &&
      pinnedExpanded &&
      pinnedSessions.some(
        (session) => getIdentityForSession(session) === editingSessionIdentity,
      ),
    [
      editingSessionIdentity,
      getIdentityForSession,
      pinnedExpanded,
      pinnedSectionVisible,
      pinnedSessions,
    ],
  );
  const editingSessionIdForSections = pinnedSectionHostsEditing
    ? undefined
    : editingSession?.sessionId;

  const buildSessionTreeRows = useCallback(
    (treeSessions: readonly DaemonSessionSummary[]) =>
      buildSessionTreeSection<{ renameFormDisabled?: boolean }>(
        sessionTree,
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
      !pinnedSectionHostsEditing && editingSessionIdentity !== null
        ? (session: DaemonSessionSummary) =>
            getIdentityForSession(session) === editingSessionIdentity
        : undefined;
    const renderFlatSessions = () => {
      const treeRows = sessionTree.buildRows(filteredSessions);
      const { rootCount, visibleCount, previewLimited, displayedRows } =
        resolveSessionTreePreview({
          rows: treeRows,
          baseRootLimit: projectSessionVisibleCount,
          activeSessionId: primaryActiveSessionId,
          canLimit: true,
          isEditingSession: isEditingRow,
        });
      return {
        primaryVisibleSessions: displayedRows.map((row) => row.session),
        body: (
          <>
            {displayedRows.map((row) => (
              <Fragment key={row.session.sessionId}>
                {renderSessionRow(row.session, {
                  tree: sessionTree.renderOptions(row),
                })}
              </Fragment>
            ))}
            {previewLimited && (
              <button
                type="button"
                className={styles.showAllSessions}
                onClick={() =>
                  setProjectSessionVisibleCount(
                    (count) =>
                      Math.max(count, visibleCount) +
                      SIDEBAR_SESSION_EXPAND_STEP,
                  )
                }
              >
                {t('sidebar.showMoreSessions', {
                  count: Math.min(
                    SIDEBAR_SESSION_EXPAND_STEP,
                    rootCount - visibleCount,
                  ),
                })}
              </button>
            )}
          </>
        ),
      };
    };
    // Gate notices on the resource, not the filtered view: background
    // refreshes set loading/error while retaining the settled page, so a
    // filter-empty or empty-but-settled view must not flash or swap to retry.
    if (loading && sessionsPage === undefined) {
      return { body: null, primaryVisibleSessions: [] };
    }
    if (error && sessionsPage === undefined) {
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
        body: <div className={styles.notice}>{t('sidebar.noSessions')}</div>,
      };
    }
    const resolveSectionPreview = (
      sectionId: string,
      sectionSessions: readonly DaemonSessionSummary[],
      visible: DaemonSessionSummary[],
    ) => {
      const tree = buildSessionTreeRows(sectionSessions);
      const expanded = !collapsedSessionSectionIds.has(sectionId);
      const preview = resolveSessionTreePreview({
        rows: tree.rows,
        baseRootLimit:
          primaryGroupVisibleCounts.get(sectionId) ??
          SIDEBAR_SESSION_PREVIEW_LIMIT,
        activeSessionId: primaryActiveSessionId,
        canLimit: true,
        isEditingSession: isEditingRow,
      });
      if (expanded) {
        for (const row of preview.displayedRows) visible.push(row.session);
      }
      return {
        tree,
        expanded,
        limitSection: !preview.editingBeyondBound,
        visibleCount: preview.visibleCount,
      };
    };
    if (channelSessionSections) {
      const visible: DaemonSessionSummary[] = [];
      const nodes = channelSessionSections.map((section) => {
        const { tree, expanded, limitSection, visibleCount } =
          resolveSectionPreview(section.id, section.sessions, visible);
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
      return { body: nodes, primaryVisibleSessions: visible };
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
      const { tree, expanded, limitSection, visibleCount } =
        resolveSectionPreview(section.id, section.sessions, visible);
      return (
        <SessionGroupSection
          key={section.id}
          id={section.id}
          label={section.label}
          count={tree.rootCount}
          itemCount={tree.rootCount}
          renderChildren={(limit) =>
            tree.renderNodes(limit, (row) => ({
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
          icon={
            section.kind === 'scheduled-task' ? (
              <CalendarClockIcon data-web-shell-scheduled-task-group />
            ) : undefined
          }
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
    return { body: nodes, primaryVisibleSessions: visible };
  }, [
    collapsedSessionSectionIds,
    canOrganizeWorkspace,
    channelSessionSections,
    editingSessionIdentity,
    error,
    filteredSessions,
    getIdentityForSession,
    groupBusy,
    handleDeleteGroup,
    handleRenameGroup,
    handleSessionMenuOpenChange,
    isTouchActions,
    loading,
    organizationEnabled,
    pinnedExpanded,
    pinnedSessions,
    pinnedSectionHostsEditing,
    primaryActiveSessionId,
    primaryGroupVisibleCounts,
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
  const handleArchiveRecentStandalone = useCallback(
    (session: DaemonSessionSummary) => {
      if (
        !sessionActionItems.has('archive') ||
        session.sessionId === connection.sessionId ||
        hasLiveWork(session) ||
        busySessionIdsRef.current.has(getIdentityForSession(session))
      )
        return;
      setSessionBusy(session.sessionId, true, session.workspaceCwd);
      void (async () => {
        try {
          const result = await workspace.client.archiveStandaloneSessions([
            session.sessionId,
          ]);
          if (
            !result.archived.includes(session.sessionId) &&
            !result.alreadyArchived.includes(session.sessionId) &&
            !result.notFound?.includes(session.sessionId)
          ) {
            throw new Error(
              result.errors.find(
                (entry) => entry.sessionId === session.sessionId,
              )?.message ?? t('sidebar.archiveFailed'),
            );
          }
          handleStandaloneMutation();
        } catch (error) {
          onError(error, t('sidebar.archiveFailed'));
        } finally {
          setSessionBusy(session.sessionId, false, session.workspaceCwd);
        }
      })();
    },
    [
      connection.sessionId,
      getIdentityForSession,
      handleStandaloneMutation,
      onError,
      setSessionBusy,
      sessionActionItems,
      t,
      workspace.client,
    ],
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
        const normalized = page.sessions.map((session) =>
          session.workspaceCwd ? session : { ...session, workspaceCwd: cwd },
        );
        setArchivedExtraPagesByCwd((current) => {
          const prev = current[cwd];
          const merged = new Map<string, DaemonSessionSummary>();
          for (const session of [...(prev?.sessions ?? []), ...normalized]) {
            merged.set(getIdentityForSession(session), session);
          }
          return {
            ...current,
            [cwd]: {
              sessions: [...merged.values()],
              nextCursor: page.nextCursor,
              loading: false,
            },
          };
        });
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
      effectiveArchivedSort === 'createdAt' ||
      effectiveArchivedSort === 'alphabetical';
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
    archivedSearchQuery,
    archivedWorkspaceFilter,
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
    [questionSortSupported, t],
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
    return options;
  }, [
    archivedProjectWorkspaces,
    archivedStandaloneSessionsVisible,
    archivedWorkspaceFilter,
    knownStandaloneArchivedCount,
    t,
    unfilteredArchivedWorkspaceGroups,
  ]);
  const showArchivedWorkspaceFilter =
    !lockedWorkspaceCwd &&
    showLocalArchived &&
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
      ? (managedArchivedSessions?.count ?? 0)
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
      (effectiveArchivedSort === 'createdAt' ||
        effectiveArchivedSort === 'alphabetical') &&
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
    activityDateGroupingSupported ||
    sessionSortSupported ||
    standaloneSessionsVisible ||
    sidebarWorkspaces.length > 1 ||
    workspaceFilter !== 'all';
  const sessionActionControlsVisible =
    !sectionView && sessionContent === undefined && (!collapsed || mobileOpen);
  const sessionActionButtonClassName =
    'size-8 shrink-0 cursor-pointer rounded-lg p-[7px] hover:bg-accent';
  const searchEnabled = !liveView && !hideProjectHeader;
  const [managedSearchSlot, setManagedSearchSlot] =
    useState<HTMLDivElement | null>(null);
  const [managedHomeNode, setManagedHomeNode] = useState<HTMLDivElement | null>(
    null,
  );
  const [managedHostNode, setManagedHostNode] = useState<HTMLDivElement | null>(
    null,
  );
  // The managed navigation is a portal target rendered by the host. Moving the
  // wrapper between the sidebar and the dialog keeps the target node — and the
  // portal mounted into it — alive; re-parenting the React element instead
  // unmounts it and refetches the managed list on every open/close.
  useLayoutEffect(() => {
    if (!managedHostNode) return;
    if (searchOpen && managedSearchSlot) {
      managedSearchSlot.appendChild(managedHostNode);
      return () => {
        managedHomeNode?.appendChild(managedHostNode);
      };
    }
  }, [searchOpen, managedSearchSlot, managedHomeNode, managedHostNode]);
  // Managed session rows are portaled into the dialog from another React
  // tree, so React never dispatches their synthetic events through this
  // wrapper. Only a native listener observes the row selection.
  useEffect(() => {
    if (!managedHostNode || !searchOpen) return;
    const dismiss = (event: Event) => {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        !target.closest('[data-managed-session-id]')
      )
        return;
      if (
        event instanceof KeyboardEvent &&
        (event.isComposing ||
          event.keyCode === 229 ||
          (event.key !== 'Enter' && event.key !== ' '))
      )
        return;
      setSearchOpen(false);
      onSearchQueryChange?.('');
    };
    managedHostNode.addEventListener('click', dismiss);
    managedHostNode.addEventListener('keydown', dismiss);
    return () => {
      managedHostNode.removeEventListener('click', dismiss);
      managedHostNode.removeEventListener('keydown', dismiss);
    };
  }, [managedHostNode, searchOpen, onSearchQueryChange]);
  // The activity panel replaces the session list, so a query typed there
  // filters rows the panel never shows.
  const topRowSearchVisible =
    searchEnabled &&
    !activityOpen &&
    (!collapsed || mobileOpen || homePreviewOpen);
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
  const primaryNavEntries: Array<{
    key: string;
    label: string;
    active: boolean;
    disabled?: boolean;
    testId?: string;
    customId?: string;
    icon: ReactNode;
    iconOverlay?: ReactNode;
    trailingBadge?: ReactNode;
    onClick: () => void;
  }> = [];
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
          if (onSelectCustomItem) {
            onSelectCustomItem(item);
          } else {
            if (mobileOpen) onMobileClose?.();
            item.onClick?.();
          }
        }),
    });
  }
  const primaryNavigation = !railLayout && hasScrollingPrimaryNav && (
    <div className={styles.primaryNav}>
      {primaryNavEntries.map((entry) => (
        <button
          key={entry.key}
          className={styles.pluginButton}
          type="button"
          data-testid={entry.testId}
          data-web-shell-sidebar-custom-item={entry.customId}
          title={entry.label}
          aria-label={entry.label}
          aria-current={entry.customId && entry.active ? 'page' : undefined}
          disabled={entry.disabled}
          onClick={entry.onClick}
        >
          <span className={styles.navIcon}>
            {entry.icon}
            {collapsed && entry.iconOverlay}
          </span>
          {!collapsed && (
            <>
              <span>{entry.label}</span>
              {entry.trailingBadge}
            </>
          )}
        </button>
      ))}
      {primaryNavOptions?.render?.()}
    </div>
  );
  const collapseControl = (mobileOpen || footerItems.has('collapse')) && (
    <button
      className={styles.collapseButton}
      data-web-shell-sidebar-collapse
      type="button"
      title={
        railLayout
          ? undefined
          : mobileOpen || navigationExpanded
            ? t('sidebar.collapse')
            : t('sidebar.expand')
      }
      aria-label={
        mobileOpen || navigationExpanded
          ? t('sidebar.collapse')
          : t('sidebar.expand')
      }
      onClick={() =>
        mobileOpen ? onMobileClose?.() : onCollapsedChange(navigationExpanded)
      }
    >
      {!navigationExpanded && !mobileOpen ? (
        <PanelLeftOpenIcon
          size={16}
          strokeWidth={1.2}
          className="rtl:-scale-x-100"
        />
      ) : (
        <PanelLeftCloseIcon
          size={16}
          strokeWidth={1.2}
          className="rtl:-scale-x-100"
        />
      )}
    </button>
  );
  const footerOptions =
    footer && typeof footer === 'object' ? footer : undefined;
  const customSettingsHandler = footerOptions?.onOpenSettings;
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
  const RAIL_ITEM_HEIGHT = 40;
  const RAIL_ITEM_GAP = 6;
  const RAIL_ITEM_STEP = RAIL_ITEM_HEIGHT + RAIL_ITEM_GAP;
  const RAIL_SECTION_GAP = 16;
  const overloadInRail =
    overloadPaused && (homeHidden || sectionView) && !homePreviewOpen;
  const diskInRail =
    diskAlertActive && (homeHidden || sectionView) && !homePreviewOpen;
  const railBaseFooterSlots =
    (railSettingsVisible ? 1 : 0) +
    (hasBaseMoreContent ? 1 : 0) +
    (collapseControl ? 1 : 0);
  const railBaseFooterHeight =
    railBaseFooterSlots > 0
      ? railBaseFooterSlots * RAIL_ITEM_HEIGHT +
        (railBaseFooterSlots - 1) * RAIL_ITEM_GAP
      : 0;
  const railNavAvailableWithoutExtraMore =
    railHeight -
    RAIL_ITEM_HEIGHT -
    (overloadInRail ? 38 : 0) -
    (diskInRail ? 38 : 0) -
    (railBaseFooterHeight > 0 ? railBaseFooterHeight + RAIL_SECTION_GAP : 0) -
    RAIL_ITEM_GAP;
  const railNavTotalHeight =
    primaryNavEntries.length > 0
      ? primaryNavEntries.length * RAIL_ITEM_STEP - RAIL_ITEM_GAP
      : 0;
  const railNavOverflows =
    railLayout &&
    railHeight > 0 &&
    primaryNavEntries.length > 0 &&
    railNavTotalHeight > railNavAvailableWithoutExtraMore;
  const railNavVisibleCount = !railNavOverflows
    ? primaryNavEntries.length
    : (() => {
        const extraMoreHeight = hasBaseMoreContent
          ? 0
          : railBaseFooterSlots > 0
            ? RAIL_ITEM_STEP
            : RAIL_ITEM_HEIGHT + RAIL_SECTION_GAP;
        const availWithMore =
          railNavAvailableWithoutExtraMore - extraMoreHeight;
        return Math.max(
          0,
          Math.floor((availWithMore + RAIL_ITEM_GAP) / RAIL_ITEM_STEP),
        );
      })();
  const visibleRailNavEntries = primaryNavEntries.slice(0, railNavVisibleCount);
  const overflowRailNavEntries = primaryNavEntries.slice(railNavVisibleCount);
  const hasActiveOverflowNav = overflowRailNavEntries.some(
    (entry) => entry.active,
  );
  const railMoreButtonVisible =
    hasBaseMoreContent || overflowRailNavEntries.length > 0;
  const railFooterVisible =
    railSettingsVisible || railMoreButtonVisible || Boolean(collapseControl);
  useEffect(() => {
    if (!railMoreButtonVisible) setMoreOpen(false);
  }, [railMoreButtonVisible]);
  const footerContent = (footer !== false || mobileOpen) && (
    <div
      data-web-shell-sidebar-footer
      className={cx(
        styles.footer,
        !railLayout && footerCompact && styles.footerCompact,
      )}
    >
      <div className={styles.footerVersion}>
        {(railLayout || !collapsed) &&
          versionLabel &&
          footerItems.has('version') && (
            <span
              className={styles.version}
              title={`${brandName} ${versionLabel}`}
            >
              {versionLabel}
            </span>
          )}
        {railLayout ? (
          <div ref={setUpdateSlot} />
        ) : (
          showUpdate && (
            <UpdateControl
              client={workspace.client}
              collapsed={collapsed && !mobileOpen}
              currentVersion={qwenCodeVersion}
              onError={onError}
            />
          )
        )}
      </div>
      <div className={styles.footerPrimary}>
        {!railLayout && footerOptions?.render?.()}
        {!railLayout && settingsEntryEnabled && (
          <button
            className={styles.footerButton}
            type="button"
            title={t('sidebar.settings')}
            aria-label={t('sidebar.settings')}
            onClick={handleSettingsClick}
          >
            <span className={`${styles.navIcon} ${styles.settingsIcon}`}>
              <SettingsIcon size={16} strokeWidth={1.2} />
            </span>
            {!collapsed && !footerCompact && (
              <span className={styles.footerButtonLabel}>
                {t('sidebar.settings')}
              </span>
            )}
          </button>
        )}
      </div>
      <div className={styles.footerActions}>
        {footerItems.has('theme') && (
          <button
            className={styles.collapseButton}
            type="button"
            title={
              theme === WebShellThemeId.Dark
                ? t('sidebar.themeLight')
                : t('sidebar.themeDark')
            }
            aria-label={
              theme === WebShellThemeId.Dark
                ? t('sidebar.themeLight')
                : t('sidebar.themeDark')
            }
            onClick={() => {
              onThemeChange(
                theme === WebShellThemeId.Dark
                  ? WebShellThemeId.Light
                  : WebShellThemeId.Dark,
              );
              setMoreOpen(false);
            }}
          >
            {theme === WebShellThemeId.Dark ? (
              <SunIcon size={16} strokeWidth={1.2} />
            ) : (
              <MoonIcon size={16} strokeWidth={1.2} />
            )}
            {railLayout && (
              <span>
                {t(
                  theme === WebShellThemeId.Dark
                    ? 'sidebar.themeLight'
                    : 'sidebar.themeDark',
                )}
              </span>
            )}
          </button>
        )}
        {projectFeaturesEnabled &&
          canOpenSessionsOverview &&
          footerItems.has('sessionsOverview') && (
            <button
              className={styles.collapseButton}
              type="button"
              title={t('sidebar.sessionsOverview')}
              aria-label={t('sidebar.sessionsOverview')}
              aria-current={
                railLayout && activePage === 'sessions' ? 'page' : undefined
              }
              onClick={() => openNavigation(onOpenSessions)}
            >
              <LayoutGridIcon size={16} strokeWidth={1.2} />
              {railLayout && <span>{t('sidebar.sessionsOverview')}</span>}
            </button>
          )}
        {!sectionView &&
          onOpenWorkspacesOverview &&
          !lockedWorkspaceCwd &&
          footerItems.has('workspacesOverview') && (
            <button
              className={styles.collapseButton}
              type="button"
              data-testid="footer-workspaces-overview"
              title={t('sidebar.manageWorkspaces')}
              aria-label={t('sidebar.manageWorkspaces')}
              aria-current={
                railLayout && activePage === 'workspaces' ? 'page' : undefined
              }
              onClick={() => openNavigation(onOpenWorkspacesOverview)}
            >
              <FolderKanbanIcon size={16} strokeWidth={1.2} />
              {railLayout && <span>{t('sidebar.manageWorkspaces')}</span>}
            </button>
          )}
        {projectFeaturesEnabled &&
          canOpenSplitView &&
          footerItems.has('splitView') && (
            <button
              className={styles.collapseButton}
              type="button"
              title={t('sidebar.splitView')}
              aria-label={t('sidebar.splitView')}
              aria-current={
                railLayout && activePage === 'split' ? 'page' : undefined
              }
              onClick={() => openNavigation(onOpenSplitView)}
            >
              <Columns2Icon size={16} strokeWidth={1.2} />
              {railLayout && <span>{t('sidebar.splitView')}</span>}
            </button>
          )}
        {footerItems.has('daemonStatus') && (
          <button
            className={styles.collapseButton}
            type="button"
            title={t('sidebar.daemonStatus')}
            aria-label={t('sidebar.daemonStatus')}
            aria-current={
              railLayout && activePage === 'status' ? 'page' : undefined
            }
            onClick={() => openNavigation(onOpenDaemonStatus)}
          >
            <ActivityIcon size={16} strokeWidth={1.2} />
            {railLayout && <span>{t('sidebar.daemonStatus')}</span>}
          </button>
        )}
        {footerCustomItems.map((item) => {
          const isActive = item.renderContent
            ? activePage === toCustomSidebarPageKey(item.id)
            : Boolean(item.active);
          return (
            <button
              key={item.id}
              className={styles.collapseButton}
              type="button"
              title={item.label}
              aria-label={item.label}
              aria-current={isActive ? 'page' : undefined}
              disabled={item.disabled}
              data-web-shell-sidebar-custom-item={item.id}
              onClick={() =>
                openNavigation(() => {
                  if (onSelectCustomItem) onSelectCustomItem(item);
                  else item.onClick?.();
                })
              }
            >
              <span className={styles.navIcon}>{item.icon}</span>
              {railLayout && <span>{item.label}</span>}
            </button>
          );
        })}
        {railLayout ? (
          <div ref={setLocalFilesSlot} />
        ) : footerItems.has('localFiles') &&
          isPageOriginDaemon(workspace.baseUrl) ? (
          <LocalFilesControl
            triggerClassName={styles.collapseButton}
            workspaces={workspaces}
          />
        ) : null}
        {railLayout ? (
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
        ) : null}
        {!railLayout && collapseControl}
      </div>
    </div>
  );

  const actionSheetModel = (() => {
    if (!actionSheetTarget) return null;
    const latestFromCatalog =
      sessions.find(
        (candidate) =>
          getIdentityForSession(candidate) === actionSheetTarget.identity,
      ) ??
      pinnedSessions.find(
        (candidate) =>
          getIdentityForSession(candidate) === actionSheetTarget.identity,
      ) ??
      actionSheetTarget.session;
    const session = applyOptimisticPin(latestFromCatalog);
    const { standalone, recent, workspaceLabel } = actionSheetTarget;
    const sessionIdentity = actionSheetTarget.identity;
    const label = getSessionLabel(session, t('sidebar.untitledSession'));
    const stamp =
      (sessionSort === 'recencyAt' && !session.isArchived
        ? session.recencyAt
        : session.updatedAt) || session.createdAt;
    const time = stamp ? formatDateTime(stamp) : '';
    const busy = Boolean(
      standalone?.busy || busySessionIds.has(sessionIdentity),
    );
    const exporting = Boolean(
      standalone?.busy || exportingSessionIds.has(sessionIdentity),
    );
    const completedUnread =
      !isCurrentSession(session) && completedUnreadIds.has(sessionIdentity);
    const liveStarting =
      livePresence?.state === 'starting' &&
      (livePresence.coordinator?.sessionId === session.sessionId ||
        (livePresence.callId !== undefined &&
          session.sourceId === `realtime_voice:${livePresence.callId}`));
    const items: SessionActionSheetItem[] = [];
    let showGroup = false;

    if (recent) {
      const running = hasLiveWork(session);
      if (sessionActionItems.has('pin')) {
        const pinLabel = session.isPinned
          ? t('sidebar.unpin')
          : t('sidebar.pin');
        items.push({
          id: 'pin',
          label: pinLabel,
          disabled:
            busy || recent.isStandalone || !canOrganizeSession(session, 'pin'),
          disabledTitle: recent.isStandalone
            ? t('sidebar.standalonePinUnavailable')
            : undefined,
          onSelect: () => handleTogglePin(session),
        });
      }
      if (sessionActionItems.has('archive')) {
        const archiveDisabled =
          busy ||
          recent.isCurrent ||
          running ||
          (!recent.isStandalone && !canArchiveSession(session));
        items.push({
          id: 'archive',
          label: t('sidebar.archive'),
          disabled: archiveDisabled,
          disabledTitle: recent.isCurrent
            ? t('sidebar.archiveCurrentDisabled')
            : running
              ? t('sidebar.archiveRunningDisabled')
              : undefined,
          onSelect: () => recent.onArchive(),
        });
      }
    } else {
      const isCurrent = standalone
        ? standalone.active
        : isCurrentSession(session);
      const running = hasLiveWork(session);
      const showPin = !standalone && canOrganizeSession(session, 'pin');
      const showArchive = standalone
        ? sessionActionItems.has('archive') && Boolean(standalone.onArchive)
        : session.sourceType !== 'qwen-live' &&
          sessionActionItems.has('archive') &&
          canMutateSessionArchive(session);
      const showRename = standalone
        ? sessionActionItems.has('rename')
        : canRenameSession(session);
      const showBindPr =
        !standalone &&
        sessionActionItems.has('bindPr') &&
        canMutateSessionMetadata(session);
      const showExport = standalone
        ? sessionActionItems.has('export')
        : sessionActionItems.has('export') &&
          Boolean(getActiveExportScope(session));
      const showDelete = standalone
        ? sessionActionItems.has('delete')
        : canShowDeleteSession(session);
      const currentStandalone = Boolean(standalone?.active);
      const deleteBlocked = sessionBlocksDelete(session, isCurrent);
      const deleteDisabled = busy || currentStandalone || deleteBlocked;
      const deleteDisabledTitle = currentStandalone
        ? t('sidebar.currentStandaloneDeleteDisabled')
        : isCurrent && running
          ? t('sidebar.currentDeleteDisabled')
          : deleteBlocked
            ? t('sidebar.deleteRunningDisabled')
            : undefined;
      showGroup = !standalone && canOrganizeSession(session, 'group');
      const showSplit =
        !standalone &&
        isWebShellSessionSource(session.sourceType) &&
        canOpenSplitView &&
        Boolean(onAddSessionToSplitView) &&
        sessionActionItems.has('split') &&
        canUseWorkspaceQualifiedActions(resolveSessionWorkspaceScope(session));
      const splitAtCapacity =
        (splitSessionIds?.length ?? 0) >= MAX_SPLIT_PANES &&
        !splitSessionIds?.includes(session.sessionId);
      const splitAlreadyOpen = Boolean(
        splitSessionIds?.includes(session.sessionId),
      );
      const splitCurrentDisabled = isCurrent && !splitSessionIds;

      if (showPin) {
        items.push({
          id: 'pin',
          label: session.isPinned ? t('sidebar.unpin') : t('sidebar.pin'),
          disabled: busy,
          onSelect: () => handleTogglePin(session),
        });
      }
      if (showRename) {
        items.push({
          id: 'rename',
          label: t('sidebar.rename'),
          disabled: busy,
          opensDialog: true,
          onSelect: () => {
            if (standalone) standalone.onRename();
            else openRenameDialog(session);
          },
        });
      }
      if (showBindPr) {
        items.push({
          id: 'bindPr',
          label: t('sessionsOverview.bindPr'),
          disabled: busy,
          opensDialog: true,
          onSelect: () => handleBindPrFromMenu(session),
        });
      }
      for (const action of buildAutofixMenuActions(
        session,
        Boolean(standalone),
      )) {
        items.push({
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
      }
      if (showGroup) {
        const activeColor =
          session.color && SESSION_GROUP_COLORS.includes(session.color)
            ? session.color
            : null;
        const activeGroup = !activeColor
          ? (groups.find((entry) => entry.id === session.groupId) ??
            menuGroups.find((entry) => entry.id === session.groupId))
          : undefined;
        items.push({
          id: 'group',
          label: t('sidebar.sessionGroup'),
          disabled: busy,
          opensGroupSubpage: true,
          trailingLabel: activeColor
            ? t(`sidebar.groupColor.${activeColor}`)
            : activeGroup?.name,
          onSelect: () => undefined,
        });
      }
      if (!standalone && getMoveTargets(session).length > 0) {
        items.push({
          id: 'move',
          label: t('sidebar.moveToWorkspace'),
          disabled: busy || running,
          disabledTitle: running ? t('sidebar.moveRunningDisabled') : undefined,
          opensDialog: true,
          onSelect: () => {
            setMoveError(undefined);
            setMoveCandidate(session);
          },
        });
      }
      if (showArchive) {
        items.push({
          id: 'archive',
          label: t('sidebar.archive'),
          disabled: busy || isCurrent || running,
          disabledTitle: isCurrent
            ? t('sidebar.archiveCurrentDisabled')
            : running
              ? t('sidebar.archiveRunningDisabled')
              : undefined,
          onSelect: () => {
            if (standalone) standalone.onArchive?.();
            else handleArchive(session);
          },
        });
      }
      if (showExport) {
        items.push({
          id: 'export',
          label: t('sidebar.export'),
          disabled: exporting,
          onSelect: () => {
            if (standalone) standalone.onExport();
            else handleExportSession(session);
          },
        });
      }
      if (showSplit) {
        items.push({
          id: 'split',
          label: t('sidebar.addToSplitView'),
          disabled:
            busy || splitAtCapacity || splitAlreadyOpen || splitCurrentDisabled,
          disabledTitle: splitAtCapacity
            ? t('sidebar.splitAtCapacity', { max: MAX_SPLIT_PANES })
            : splitAlreadyOpen
              ? t('sidebar.splitAlreadyOpen')
              : splitCurrentDisabled
                ? t('sidebar.splitCurrentDisabled')
                : undefined,
          onSelect: () => onAddSessionToSplitView?.(session.sessionId),
        });
      }
      if (showDelete) {
        items.push({
          id: 'delete',
          label: t('sidebar.delete'),
          disabled: deleteDisabled,
          disabledTitle: deleteDisabledTitle,
          destructive: true,
          opensDialog: true,
          onSelect: () => {
            if (standalone) standalone.onDelete();
            else handleDeleteSession(session);
          },
        });
      }
    }

    const selectedColor =
      session.color && SESSION_GROUP_COLORS.includes(session.color)
        ? session.color
        : null;
    const selectedGroupId =
      !selectedColor &&
      session.groupId &&
      menuGroups.some((entry) => entry.id === session.groupId)
        ? session.groupId
        : null;

    const sheetCwd =
      nonEmptyCwd(getSessionWorkspaceCwd(session)) ?? session.workspaceCwd;
    const sheetReadOnly =
      Boolean(standalone) ||
      Boolean(recent?.isStandalone) ||
      resolveSessionWorkspaceScope(session).kind === 'untrusted';
    return {
      session: { ...session, workspaceCwd: sheetCwd },
      label,
      time,
      completedUnread,
      onRefreshPr: getSessionPrRefreshAction(session, {
        standalone: Boolean(standalone) || Boolean(recent?.isStandalone),
      }),
      readOnly: sheetReadOnly,
      parentSession: getParentSessionDetails(session, sheetCwd, sheetReadOnly),
      childSessionCount: actionSheetTarget.childSessionCount,
      // Mirror the desktop details popover: the starting spinner outranks run
      // dots, not actionable approval/question cues.
      statusLabel:
        liveStarting &&
        !session.isWaitingForPermission &&
        !session.isWaitingForUserQuestion
          ? t('live.state.starting')
          : undefined,
      workspaceLabel,
      items,
      groupPicker: showGroup
        ? {
            loading: actionSheetGroupsLoading,
            groups: menuGroups,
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

  const sidebarTree = (
    <>
      {searchOpen && searchEnabled && (
        <SessionSearchDialog
          recencySortSupported={recencySortSupported}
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
          additionalContent={
            managedWorkspaces && !sectionView ? (
              <div ref={setManagedSearchSlot} />
            ) : undefined
          }
          onQueryChange={(query) => {
            onSearchQueryChange?.(query);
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
      <aside
        ref={sidebarRef}
        className={cx(
          styles.sidebar,
          !railLayout &&
            (footerItems.has('version') || showUpdate) &&
            styles.withVersion,
          railLayout && styles.railLayout,
          (railLayout ? homeHidden : collapsed) && styles.collapsed,
          isResizing && styles.resizing,
          mobileOpen && styles.mobileOpen,
        )}
        aria-label={t('sidebar.label')}
        data-compact={
          containerWidth !== undefined && containerWidth <= 760 ? '' : undefined
        }
        data-docked-tablet={
          containerWidth !== undefined &&
          isDockedTabletContainer(containerWidth, railLayout)
            ? ''
            : undefined
        }
        data-narrow={isNarrowSidebar ? '' : undefined}
        data-web-shell-sidebar-selection-mode={
          selectionMode && !bulkWorking && !bulkDeleteCandidate ? '' : undefined
        }
        style={sidebarStyle}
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
          statusLabel={actionSheetModel?.statusLabel}
          workspaceLabel={actionSheetModel?.workspaceLabel}
          parentSession={actionSheetModel?.parentSession}
          childSessionCount={actionSheetModel?.childSessionCount}
          readOnly={actionSheetModel?.readOnly}
          showDetails={sessionActionItems.has('details')}
          actions={actionSheetModel?.items ?? []}
          groupPicker={actionSheetModel?.groupPicker}
          returnFocusEl={actionSheetTarget?.returnFocusEl ?? null}
        />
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
        {bindPrCandidate && (
          <BindSessionPrDialog
            workspaceCwd={getSessionWorkspaceCwd(bindPrCandidate) ?? ''}
            busy={bindPrSubmitting}
            error={bindPrError}
            onSubmit={submitBindPr}
            onClose={() => {
              bindPrRequestRef.current++;
              setBindPrCandidate(null);
              setBindPrSubmitting(false);
              setBindPrError(undefined);
            }}
          />
        )}
        {moveCandidate && (
          <MoveSessionDialog
            targets={getMoveTargets(moveCandidate)}
            busy={moveSubmitting}
            error={moveError}
            onSubmit={(targetCwd) => void submitMove(moveCandidate, targetCwd)}
            onClose={() => {
              if (!moveSubmitting) setMoveCandidate(null);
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
              {bulkDeleteCandidate.sessions.some((session) =>
                isCurrentSession(session),
              ) && (
                <p className={styles.confirmDescription}>
                  {t('sidebar.bulkDeleteIncludesCurrent')}
                </p>
              )}
              {bulkDeleteCandidate.skippedCount > 0 && (
                <p className={styles.confirmDescription}>
                  {t('sidebar.bulkDeleteSkippedNote', {
                    count: bulkDeleteCandidate.skippedCount,
                  })}
                </p>
              )}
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
          <Popover
            open={navigationHint !== null}
            onOpenChange={(open) => {
              if (!open) setNavigationHint(null);
            }}
          >
            {navigationHint && (
              <PopoverAnchor virtualRef={{ current: navigationHint }} />
            )}
            <nav
              ref={railNavRef}
              onPointerOver={(event) => {
                if (event.pointerType !== 'mouse') return;
                // Opening the compact drawer slides the rail directly under the
                // hamburger button's resting cursor (x=12..52, y=12..52), firing
                // a synthetic mouse pointerover on Home before the user moves.
                // Require an explicit pointer move after mobileOpen before
                // showing hover hints so the drawer opens cleanly.
                if (railHintRequiresMoveRef.current) return;
                const button = (event.target as Element).closest('button');
                setNavigationHint(
                  !moreOpen &&
                    !button?.hasAttribute('data-web-shell-overload-strip') &&
                    !(
                      homePreviewAvailable &&
                      button?.hasAttribute('data-web-shell-home-trigger')
                    ) &&
                    event.currentTarget.contains(button)
                    ? button
                    : null,
                );
              }}
              onPointerMove={(event) => {
                if (
                  event.pointerType !== 'mouse' ||
                  !railHintRequiresMoveRef.current
                )
                  return;
                railHintRequiresMoveRef.current = false;
                const button = (event.target as Element).closest('button');
                setNavigationHint(
                  !moreOpen &&
                    !button?.hasAttribute('data-web-shell-overload-strip') &&
                    !button?.hasAttribute('data-web-shell-disk-strip') &&
                    !(
                      homePreviewAvailable &&
                      button?.hasAttribute('data-web-shell-home-trigger')
                    ) &&
                    event.currentTarget.contains(button)
                    ? button
                    : null,
                );
              }}
              onPointerOut={(event) => {
                const button = (event.target as Element).closest('button');
                if (
                  !(event.relatedTarget instanceof Node) ||
                  !button?.contains(event.relatedTarget)
                ) {
                  setNavigationHint(null);
                }
              }}
              onFocusCapture={(event) => {
                const button = event.target.closest('button');
                // Only show keyboard-focus hints for focus-visible navigation
                // (Tab/arrow traversal), not mouse-click focus such as
                // clicking the compact drawer trigger or rail buttons —
                // otherwise a floating "Home"/"Expand" tooltip paints over the
                // opened drawer or composer. Treat unsupported `:focus-visible`
                // selectors (e.g. jsdom) as keyboard-visible when focused.
                let focusVisible = true;
                try {
                  if (button && typeof button.matches === 'function') {
                    focusVisible = button.matches(':focus-visible');
                  }
                } catch {
                  focusVisible = true;
                }
                setNavigationHint(
                  focusVisible &&
                    !moreOpen &&
                    !(
                      homePreviewAvailable &&
                      button?.hasAttribute('data-web-shell-home-trigger')
                    ) &&
                    event.currentTarget.contains(button)
                    ? button
                    : null,
                );
              }}
              onBlurCapture={() => setNavigationHint(null)}
              onClickCapture={() => setNavigationHint(null)}
              onKeyDownCapture={(event) => {
                if (event.key === 'Escape' && navigationHint !== null) {
                  setNavigationHint(null);
                }
              }}
              className={styles.rail}
              aria-label={t('sidebar.navigation')}
              data-web-shell-navigation-rail
            >
              <div className={styles.railPrimary}>
                {(overloadInRail || diskInRail) && renderHealthStrips(true)}
                <button
                  type="button"
                  className={styles.pluginButton}
                  aria-label={
                    collapsedSessionStatusLabel
                      ? `${t('sidebar.home')}: ${collapsedSessionStatusLabel}`
                      : t('sidebar.home')
                  }
                  aria-current={activePage === 'home' ? 'page' : undefined}
                  aria-expanded={!homeHidden || homePreviewOpen}
                  aria-haspopup={homePreviewAvailable ? 'dialog' : undefined}
                  onClick={() => openNavigation(onOpenHome, true)}
                  data-web-shell-home-trigger
                  ref={homeTriggerRef}
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'mouse' && homePreviewAvailable) {
                      setMoreOpen(false);
                      setHomePreviewOpen(true);
                    }
                  }}
                >
                  <span className={styles.navIcon}>
                    <HouseIcon size={16} strokeWidth={1.2} />
                    {collapsedSessionStatus && (
                      <span
                        className={cx(
                          styles.collapsedSessionStatusDot,
                          collapsedSessionStatus === 'approval' &&
                            styles.collapsedSessionStatusApproval,
                          collapsedSessionStatus === 'question' &&
                            styles.collapsedSessionStatusQuestion,
                        )}
                        data-web-shell-collapsed-session-status={
                          collapsedSessionStatus
                        }
                      />
                    )}
                  </span>
                </button>
                {visibleRailNavEntries.length > 0 && (
                  <div className={styles.primaryNav}>
                    {visibleRailNavEntries.map((entry) => (
                      <button
                        key={entry.key}
                        className={styles.pluginButton}
                        type="button"
                        data-testid={entry.testId}
                        data-web-shell-sidebar-custom-item={entry.customId}
                        aria-label={entry.label}
                        aria-current={entry.active ? 'page' : undefined}
                        disabled={entry.disabled}
                        onClick={entry.onClick}
                      >
                        <span className={styles.navIcon}>
                          {entry.icon}
                          {entry.iconOverlay}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {railFooterVisible && (
                <div className={styles.footer} data-web-shell-rail-footer>
                  {railSettingsVisible && (
                    <button
                      className={styles.collapseButton}
                      type="button"
                      data-web-shell-rail-settings
                      aria-label={t('sidebar.settings')}
                      aria-current={
                        activePage === 'settings' ? 'page' : undefined
                      }
                      onClick={handleSettingsClick}
                    >
                      <span
                        className={`${styles.navIcon} ${styles.settingsIcon}`}
                      >
                        <SettingsIcon size={16} strokeWidth={1.2} />
                      </span>
                    </button>
                  )}
                  {railMoreButtonVisible && (
                    <Popover open={moreOpen} onOpenChange={setMoreOpen}>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          className={styles.collapseButton}
                          aria-label={t('sidebar.more')}
                          aria-current={
                            hasActiveOverflowNav ? 'page' : undefined
                          }
                          data-web-shell-rail-more-trigger
                          data-has-overflow={
                            overflowRailNavEntries.length > 0
                              ? 'true'
                              : undefined
                          }
                        >
                          <EllipsisIcon size={16} strokeWidth={1.2} />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent
                        side={isRtl ? 'left' : 'right'}
                        align="end"
                        sideOffset={8}
                        className={styles.moreMenu}
                        aria-label={t('sidebar.more')}
                        data-web-shell-sidebar-more
                        onInteractOutside={(event) => {
                          const target =
                            event.detail.originalEvent.composedPath()[0] ??
                            event.target;
                          if (
                            target instanceof Element &&
                            target.closest(
                              '[data-web-shell-local-files-panel], [data-web-shell-desktop-relay-panel], [data-web-shell-update-manual]',
                            )
                          )
                            event.preventDefault();
                        }}
                      >
                        {overflowRailNavEntries.length > 0 && (
                          <div
                            className={styles.moreOverflowNav}
                            data-web-shell-rail-overflow-nav
                          >
                            {overflowRailNavEntries.map((entry) => (
                              <button
                                key={entry.key}
                                className={styles.footerButton}
                                type="button"
                                data-testid={entry.testId}
                                data-web-shell-sidebar-custom-item={
                                  entry.customId
                                }
                                aria-label={entry.label}
                                aria-current={entry.active ? 'page' : undefined}
                                disabled={entry.disabled}
                                onClick={entry.onClick}
                              >
                                <span className={styles.navIcon}>
                                  {entry.icon}
                                </span>
                                <span className={styles.footerButtonLabel}>
                                  {entry.label}
                                </span>
                                {entry.trailingBadge}
                              </button>
                            ))}
                          </div>
                        )}
                        {overflowRailNavEntries.length > 0 &&
                          hasBaseMoreContent && (
                            <div
                              className={styles.moreMenuDivider}
                              role="separator"
                            />
                          )}
                        {hasBaseMoreContent && footerContent}
                      </PopoverContent>
                      {showUpdate && (
                        <UpdateControl
                          client={workspace.client}
                          collapsed={false}
                          currentVersion={qwenCodeVersion}
                          onError={onError}
                          portalContainer={updateSlot}
                        />
                      )}
                      {footerItems.has('localFiles') &&
                        isPageOriginDaemon(workspace.baseUrl) && (
                          <LocalFilesControl
                            triggerClassName={styles.moreLocalFiles}
                            workspaces={workspaces}
                            portalContainer={localFilesSlot}
                          />
                        )}
                      {footerItems.has('desktopRelay') &&
                        isPageOriginDaemon(workspace.baseUrl) && (
                          <DesktopRelayControl
                            triggerClassName={styles.moreLocalFiles}
                            workspaces={workspaces}
                            portalContainer={desktopRelaySlot}
                            showWhenIdle={Boolean(
                              footerOptions?.items?.includes('desktopRelay') ||
                                workspace.capabilities?.features?.includes(
                                  'client_mcp_over_ws',
                                ),
                            )}
                          />
                        )}
                    </Popover>
                  )}
                  {collapseControl}
                </div>
              )}
            </nav>
            <PopoverContent
              role="tooltip"
              side={isRtl ? 'left' : 'right'}
              sideOffset={8}
              className="pointer-events-none w-auto bg-black px-3 py-1.5 text-xs text-white duration-0 data-open:animate-none data-closed:animate-none"
              onOpenAutoFocus={(event) => event.preventDefault()}
              onCloseAutoFocus={(event) => event.preventDefault()}
            >
              {navigationHint?.getAttribute('aria-label')}
            </PopoverContent>
          </Popover>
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
          }}
        >
          {sectionView && (
            <>
              <div className={styles.sectionHeader}>
                {t(liveView ? 'sidebar.live' : 'sidebar.channels')}
                {channelView && searchEnabled && shouldRenderBrand && (
                  <div className={styles.topRowActions}>
                    {renderSearchToggle(styles.searchToggle)}
                  </div>
                )}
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
            <>
              <div className={styles.topRow}>
                {branding?.render ? (
                  branding.render()
                ) : (
                  <>
                    <span className={styles.brandLogo} aria-hidden="true">
                      {brand.logo ||
                        (brand.logoDataUri ? (
                          // `key` remounts on a new URI: after one decode
                          // failure, the failed state must not stick to the
                          // next logo.
                          <BrandLogoImage
                            key={brand.logoDataUri}
                            dataUri={brand.logoDataUri}
                            theme={theme}
                          />
                        ) : (
                          <IconQwenLogo theme={theme} />
                        ))}
                    </span>
                    {(!collapsed || mobileOpen || homePreviewOpen) && (
                      <span className={styles.brandName}>{brandName}</span>
                    )}
                  </>
                )}
                <div className={styles.topRowActions}>
                  {activityEnabled &&
                    (!railLayout ||
                      !collapsed ||
                      mobileOpen ||
                      homePreviewOpen) && (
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
                        {activityEntries.some(
                          (entry) =>
                            isActivityEligible(entry, activityPreferences) &&
                            activityNeedsAttention(entry),
                        ) && (
                          <span
                            className="absolute end-1 top-1 size-1.5 rounded-full bg-primary"
                            data-activity-attention
                          />
                        )}
                      </button>
                    )}
                  {topRowSearchVisible &&
                    renderSearchToggle(styles.searchToggle)}
                </div>
              </div>
            </>
          )}
          {!sectionView &&
            !selectionMode &&
            (overloadPaused || diskAlertActive) &&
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
                  <button
                    className={styles.newChatButton}
                    type="button"
                    title={t('sidebar.newTask')}
                    aria-label={t('sidebar.newTask')}
                    disabled={newSessionDisabled}
                    onClick={() => handleNewSession()}
                  >
                    <span className={styles.navIcon}>
                      <SquarePenIcon size={16} strokeWidth={1.2} />
                    </span>
                    {(!collapsed || homePreviewOpen) && (
                      <span>{t('sidebar.newTask')}</span>
                    )}
                  </button>
                ) : null}
                {sessionActionControlsVisible && (
                  <div className="ms-auto flex shrink-0 items-center gap-1">
                    {displayMenuEnabled && hideProjectHeader && (
                      <SessionSortMenu
                        value={sessionSort}
                        onChange={changeSessionSort}
                        workspaceValue={workspaceFilter}
                        onWorkspaceChange={changeWorkspaceFilter}
                        groupValue={sessionGroupBy}
                        onGroupChange={changeSessionGroupBy}
                        groupEnabled={activityDateGroupingSupported}
                        workspaces={sidebarWorkspaces}
                        sortEnabled={sessionSortSupported}
                        recencyEnabled={recencySortSupported}
                        questionEnabled={questionSortSupported}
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
            ref={sidebarBodyRef}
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
              {!channelView &&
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
              {!channelView &&
                (!liveNavigationEnabled || liveView) &&
                liveWorkspaces.map((ws) => (
                  <WorkspaceSection
                    sortBy={sessionSortSupported ? sessionSort : undefined}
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
                    excludePinned={
                      !liveView && selectedSessionSource !== 'channel'
                    }
                    mapSession={applyOptimisticPin}
                    isPinnedSectionMember={isPinnedSectionMember}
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
                    <div className={styles.pinnedSessionList}>
                      {pinnedSessions.map((session) =>
                        renderSessionRow(session),
                      )}
                    </div>
                  )}
                </>
              )}
              {!liveView && !hideProjectHeader && (
                <div className={styles.projectsHeader}>
                  {activityDateMode ? (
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
                          value={sessionSort}
                          onChange={changeSessionSort}
                          workspaceValue={workspaceFilter}
                          onWorkspaceChange={changeWorkspaceFilter}
                          groupValue={sessionGroupBy}
                          onGroupChange={changeSessionGroupBy}
                          groupEnabled={activityDateGroupingSupported}
                          workspaces={sidebarWorkspaces}
                          sortEnabled={sessionSortSupported}
                          recencyEnabled={recencySortSupported}
                          questionEnabled={questionSortSupported}
                          triggerClassName={styles.projectsHeaderAction}
                        />
                      )}
                    {!activityDateMode &&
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
                      onOpenAddWorkspace && (
                        <button
                          className={styles.projectsHeaderAction}
                          type="button"
                          title={t('sidebar.addWorkspace')}
                          aria-label={t('sidebar.addWorkspace')}
                          onClick={onOpenAddWorkspace}
                        >
                          <PlusIcon />
                        </button>
                      )}
                  </div>
                </div>
              )}
              {/* Managed 历史由外部 App Host 注入，不受本地 Workspaces
                  折叠状态控制；否则折叠分组会把仍有效的 Managed 会话一起隐藏。 */}
              {!channelView && !liveView && managedWorkspaces && (
                <div ref={setManagedHomeNode}>
                  <div ref={setManagedHostNode}>{managedWorkspaces}</div>
                </div>
              )}
              <div
                className="flex flex-col"
                hidden={liveView || (!projectsExpanded && !activityDateMode)}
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
                          renderSession={(entry) =>
                            renderSessionRow(entry.session)
                          }
                        />
                      )}
                      {renderedProjectWorkspaces.map((ws) => (
                        <div
                          key={ws.id}
                          data-sidebar-workspace={ws.cwd}
                          className={cx(
                            workspaceDrag?.cwd !== ws.cwd &&
                              workspaceDrag?.targetCwd === ws.cwd &&
                              (workspaceDrag.after
                                ? styles.workspaceDropAfter
                                : styles.workspaceDropBefore),
                          )}
                          onDragOver={(event) => {
                            if (!workspaceDrag || !canReorderWorkspaces) return;
                            event.preventDefault();
                            event.dataTransfer.dropEffect = 'move';
                            const bounds =
                              event.currentTarget.getBoundingClientRect();
                            const after =
                              event.clientY > bounds.top + bounds.height / 2;
                            if (
                              workspaceDrag.targetCwd !== ws.cwd ||
                              workspaceDrag.after !== after
                            ) {
                              setWorkspaceDrag({
                                ...workspaceDrag,
                                targetCwd: ws.cwd,
                                after,
                              });
                            }
                          }}
                          onDragLeave={(event) => {
                            if (
                              event.relatedTarget instanceof Node &&
                              event.currentTarget.contains(event.relatedTarget)
                            ) {
                              return;
                            }
                            if (workspaceDrag?.targetCwd !== ws.cwd) return;
                            setWorkspaceDrag({
                              ...workspaceDrag,
                              targetCwd: undefined,
                            });
                          }}
                          onDrop={(event) => {
                            if (!workspaceDrag || !canReorderWorkspaces) return;
                            event.preventDefault();
                            const bounds =
                              event.currentTarget.getBoundingClientRect();
                            const next = reorderWorkspace(
                              orderedProjectWorkspaces.map(
                                (entry) => entry.cwd,
                              ),
                              workspaceDrag.cwd,
                              ws.cwd,
                              event.clientY > bounds.top + bounds.height / 2,
                            );
                            if (next) {
                              void saveOrder(next);
                            }
                            setWorkspaceDrag(null);
                          }}
                        >
                          <WorkspaceSection
                            sortBy={
                              sessionSortSupported ? sessionSort : undefined
                            }
                            activeSessionId={activeSessionIdFor(ws.cwd)}
                            isSessionUnread={isSessionUnread}
                            workspace={ws}
                            expansionRequest={
                              workspaceExpansionRequest?.scope ===
                              workspaceOrderScope
                                ? workspaceExpansionRequest
                                : undefined
                            }
                            temporarilyCollapsed={workspaceDrag !== null}
                            dragHandleProps={
                              !selectionMode &&
                              !lockedWorkspaceCwd &&
                              canReorderWorkspaces &&
                              orderedProjectWorkspaces.length > 1
                                ? {
                                    draggable: true,
                                    onDragStart: (event) => {
                                      event.dataTransfer.effectAllowed = 'move';
                                      event.dataTransfer.setData(
                                        'application/x-qwen-workspace-cwd',
                                        ws.cwd,
                                      );
                                      workspaceDragScrollTopRef.current =
                                        sidebarBodyRef.current?.scrollTop;
                                      setOpenWorkspaceMenuId(null);
                                      // Moving the source during dragstart cancels native dragging.
                                      workspaceDragStartRef.current = {
                                        cwd: ws.cwd,
                                        timer: window.setTimeout(() => {
                                          workspaceDragStartRef.current =
                                            undefined;
                                          setWorkspaceDrag({
                                            cwd: ws.cwd,
                                            targetCwd: ws.cwd,
                                            after: false,
                                          });
                                        }, 0),
                                      };
                                    },
                                    onDragEnd: () => {
                                      window.clearTimeout(
                                        workspaceDragStartRef.current?.timer,
                                      );
                                      workspaceDragStartRef.current = undefined;
                                      setWorkspaceDrag(null);
                                    },
                                  }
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
                            isTouchActions={isTouchActions}
                            onGroupMenuOpenChange={handleSessionMenuOpenChange}
                            overviewEnabled={
                              !channelView && workspaceOverviewEnabled
                            }
                            overviewMenuOpen={openWorkspaceMenuId === ws.id}
                            overviewItems={workspaceOverviewItems}
                            onOpenOverviewItem={
                              projectFeaturesEnabled &&
                              ws.trusted &&
                              isAbsolutePath(ws.cwd) &&
                              !ws.ssh &&
                              onOpenWorkspaceManagement
                                ? (item, cwd) =>
                                    onOpenWorkspaceManagement(item, cwd)
                                : undefined
                            }
                            manageableOverviewItems={(() => {
                              const items = new Set<WorkspaceOverviewItem>([
                                'mcp',
                                'extensions',
                                'context',
                                'hooks',
                              ]);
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
                              (Boolean(onNewWorktreeSession) || isTouchActions)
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
                                    const canRemove =
                                      !lockedWorkspaceCwd &&
                                      workspaceRemovalEnabled &&
                                      !ws.primary &&
                                      ws.removable === true;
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
                                    const managementTargets: WorkspaceMenuManagementTarget[] =
                                      ws.primary
                                        ? [
                                            'mcp',
                                            'skills',
                                            'extensions',
                                            'channels',
                                            'settings',
                                          ]
                                        : [
                                            'mcp',
                                            ...(workspaceSplitSkillsEnabled
                                              ? (['skills'] as const)
                                              : []),
                                            'extensions',
                                            ...(channelManagementEnabled
                                              ? (['channels'] as const)
                                              : []),
                                            'settings',
                                          ];
                                    const workspaceIndex =
                                      orderedProjectWorkspaces.findIndex(
                                        (entry) => entry.cwd === ws.cwd,
                                      );
                                    const canMoveWorkspace =
                                      !lockedWorkspaceCwd &&
                                      canReorderWorkspaces &&
                                      ws.trusted &&
                                      workspaceIndex >= 0 &&
                                      orderedProjectWorkspaces.length > 1;
                                    const menuActions: WorkspaceMenuActions = {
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
                                      ...(canMoveWorkspace && workspaceIndex > 0
                                        ? {
                                            moveUp: () =>
                                              moveWorkspaceInList(ws.cwd, -1),
                                          }
                                        : {}),
                                      ...(canMoveWorkspace &&
                                      workspaceIndex <
                                        orderedProjectWorkspaces.length - 1
                                        ? {
                                            moveDown: () =>
                                              moveWorkspaceInList(ws.cwd, 1),
                                          }
                                        : {}),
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
                                      ...(canRemove
                                        ? {
                                            remove: () =>
                                              workspaceRemoval.request(ws),
                                          }
                                        : {}),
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
                                    const showInlineNewTask =
                                      ws.trusted &&
                                      (!isTouchActions ||
                                        !showWorkspaceMenu ||
                                        !effectiveMenuActions.newSession);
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
                                            aria-label={t('sidebar.newTask')}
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
                                            onCloseAutoFocus={(event) => {
                                              // Radix restores focus to the
                                              // trigger, which lives inside the
                                              // details popover's focus-open
                                              // anchor — without suppression the
                                              // popover reopens 300 ms after
                                              // every menu close and never
                                              // closes.
                                              event.preventDefault();
                                            }}
                                          />
                                        )}
                                      </div>
                                    );
                                  }
                            }
                            selectionToggle={
                              selectionMode && ws.trusted && !workspaceDrag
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
                            <div
                              className={styles.workspaceSessionBody}
                              style={
                                workspaceDrag ? { display: 'none' } : undefined
                              }
                            >
                              {body}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
                {!hideProjectHeader && workspaceFilter === 'all' && (
                  <OtherHostProjects
                    onOpenHostSession={onOpenHostSession}
                    rankOf={rankOfHost}
                  />
                )}
              </div>
              {!liveView &&
                standaloneSessionsVisible &&
                handleLoadStandaloneSession &&
                onStandaloneNotice && (
                  <StandaloneRecents
                    sortBy={sessionSortSupported ? sessionSort : undefined}
                    archiveState="active"
                    currentSessionId={connection.sessionId}
                    currentSessionReady={
                      connection.status === 'connected' &&
                      !connection.error &&
                      !connection.loadingTranscript &&
                      !connection.catchingUp
                    }
                    refreshKey={
                      standaloneRefreshKey + standaloneSessionsReloadToken
                    }
                    renderSession={(session, standalone) =>
                      renderSessionRow(session, {
                        isArchived: standalone.isArchived,
                        standalone,
                      })
                    }
                    onNewSession={onNewStandaloneSession}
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
                    onError={onError}
                    onNotice={onStandaloneNotice}
                  />
                )}
              {!sectionView &&
                !hideProjectHeader &&
                workspaceQualifiedRestCoreEnabled && (
                  <RecentSessions
                    sortBy={sessionSortSupported ? sessionSort : undefined}
                    client={workspace.client}
                    onVisibleRowsChange={setVisibleRecentRows}
                    onNewSession={() => handleNewSession(undefined, true)}
                    newSessionDisabled={newSessionDisabled}
                    refreshPaused={sessionTransitioning}
                    workspaces={projectWorkspaces}
                    includeStandalone={standaloneSessionsVisible}
                    sourceMetadataEnabled={sourceMetadataEnabled}
                    organizationEnabled={organizationEnabled}
                    batchCatalogEnabled={sessionCatalogBatchSupported}
                    liveStateEnabled={workspaceSessionLiveStateEnabled}
                    liveStateWorkspaceCwds={liveStateWorkspaceCwds}
                    currentSessionId={connection.sessionId}
                    refreshKey={
                      standaloneRefreshKey +
                      standaloneSessionsReloadToken +
                      workspaceSessionsReloadToken
                    }
                    liveStateChangeToken={catalogChangeToken}
                    renderSession={(entry) => {
                      const isStandalone = entry.workspaceCwd === undefined;
                      const session = isStandalone
                        ? entry.session
                        : applyOptimisticPin({
                            ...entry.session,
                            workspaceCwd: entry.workspaceCwd!,
                          });
                      if (
                        session.isPinned ||
                        (!isStandalone &&
                          pinnedSectionIdentities.has(
                            getIdentityForSession(session),
                          ))
                      )
                        return null;
                      const isCurrent = isStandalone
                        ? connection.sessionContext?.kind === 'standalone' &&
                          connection.sessionId === session.sessionId
                        : isCurrentSession(session);
                      const busy = busySessionIds.has(
                        getIdentityForSession(session),
                      );
                      const running = hasLiveWork(session);
                      const pinLabel = session.isPinned
                        ? t('sidebar.unpin')
                        : t('sidebar.pin');
                      const archiveDisabled =
                        busy ||
                        isCurrent ||
                        running ||
                        !sessionActionItems.has('archive') ||
                        (!isStandalone && !canArchiveSession(session));
                      return renderSessionRow(session, {
                        searchSnippet: '',
                        recent: {
                          isCurrent,
                          isStandalone,
                          onArchive: () =>
                            isStandalone
                              ? handleArchiveRecentStandalone(session)
                              : handleArchive(session),
                          onOpen: () => {
                            if (entry.workspaceCwd)
                              handleLoadSession(
                                session.sessionId,
                                entry.workspaceCwd,
                                session.artifactCount,
                              );
                            else
                              void Promise.resolve(
                                onLoadStandaloneSession?.(
                                  session.sessionId,
                                  session.displayName,
                                ),
                              ).catch((error) =>
                                onError(error, t('sidebar.switchFailed')),
                              );
                          },
                          actions: (
                            <>
                              <button
                                type="button"
                                className={cx(
                                  styles.sessionActionButton,
                                  session.isPinned &&
                                    styles.activeSessionActionButton,
                                )}
                                aria-label={pinLabel}
                                title={
                                  isStandalone
                                    ? t('sidebar.standalonePinUnavailable')
                                    : pinLabel
                                }
                                disabled={
                                  busy ||
                                  isStandalone ||
                                  !canOrganizeSession(session, 'pin')
                                }
                                onClick={() => handleTogglePin(session)}
                              >
                                <PinIcon size={16} strokeWidth={1.2} />
                              </button>
                              <button
                                type="button"
                                className={styles.sessionActionButton}
                                aria-label={t('sidebar.archive')}
                                title={
                                  isCurrent
                                    ? t('sidebar.archiveCurrentDisabled')
                                    : running
                                      ? t('sidebar.archiveRunningDisabled')
                                      : t('sidebar.archive')
                                }
                                disabled={archiveDisabled}
                                onClick={() =>
                                  isStandalone
                                    ? handleArchiveRecentStandalone(session)
                                    : handleArchive(session)
                                }
                              >
                                <ArchiveIcon size={16} strokeWidth={1.2} />
                              </button>
                            </>
                          ),
                        },
                      });
                    }}
                  />
                )}
            </SidebarSessionSurface>
          </div>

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
              <button
                type="button"
                title={t('sidebar.delete')}
                className={styles.selectionDeleteAction}
                disabled={bulkWorking || deletableSelected.length === 0}
                onClick={requestBulkDelete}
              >
                <Trash2Icon size={16} />
                <span>{t('sidebar.delete')}</span>
              </button>
            </div>
          )}
          {railLayout &&
            footer &&
            typeof footer === 'object' &&
            footer.render && (
              <div className={styles.homeFooter}>{footer.render()}</div>
            )}
        </SidebarSessionSurface>
        {!railLayout && footerContent}
        <div
          className={styles.resizeHandle}
          role="separator"
          aria-orientation="vertical"
          onPointerDown={handleResizePointerDown}
        />
      </aside>
      {archivedSection}
    </>
  );
  return (
    <SidebarHoverSuppressionContext.Provider
      value={
        sessionMenuOpen || groupMenu !== null || actionSheetTarget !== null
      }
    >
      {sidebarTree}
    </SidebarHoverSuppressionContext.Provider>
  );
}
