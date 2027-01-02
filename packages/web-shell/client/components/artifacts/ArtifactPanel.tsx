import { useDaemonTargetOptional } from '../../config/daemon-target';
import {
  RightPanelShell,
  type RightPanelEmptyAction,
  type RightPanelMenuEntry,
  type RightPanelTabDescriptor,
} from '../right-panel/RightPanelShell';
import { hasReloadSurvivableDaemonToken } from '../../config/daemon';
import type {
  DaemonSessionArtifact,
  DaemonSessionScheduledTaskStatus,
  SessionSource,
  DaemonSessionMonitorTaskStatus,
  DaemonSessionShellTaskStatus,
  DaemonSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message, TodoItem } from '../../adapters/types';
import {
  useWebShellCustomization,
  type WebShellRightPanelItem,
} from '../../customization';
import {
  TableComposerProvider,
  MarkdownSourceContext,
  type TableComposer,
} from '../table-selection/TableSelectionAction';
import { matchesTableOwner } from '../table-selection/spreadsheet';
import {
  useConnection,
  useWorkspace,
  type DaemonContextMemoryDetail,
  type DaemonFileStat,
  type DaemonSessionOwnerSnapshot,
  type DaemonSessionActions,
  type DaemonScheduledTask,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  scheduledTaskRuntimeKey,
  type SessionDurableScheduledTask,
} from '../../hooks/useSessionScheduledTasks';
import { EditorState } from '@codemirror/state';
import { basicSetup, EditorView } from 'codemirror';
import { DownloadIcon } from 'lucide-react';
import {
  ArchiveIcon,
  ChevronRightIcon,
  CircleHelpIcon,
  CirclePlusIcon,
  Code2Icon,
  EyeIcon,
  GaugeIcon,
  GlobeIcon,
  FolderIcon as FilesIcon,
  ImageIcon,
  LayersIcon,
  WrenchIcon,
  ListTreeIcon,
  MessageCirclePlusIcon,
  PackageIcon,
  SquareActivityIcon,
  SquareTerminalIcon,
  NetworkIcon,
} from 'lucide-react';
import { Button } from '../ui/button';
import { useTerminalRename } from './use-terminal-rename';
import type { TerminalUnavailableHandler } from './terminal-tabs';
import { SessionSourceNavigation } from '../sources/session-source-navigation';
import { sourceLocation } from '../sources/sourceEntries';
import { ErrorBoundary } from '../ErrorBoundary';
import { RootErrorFallback } from '../RootErrorFallback';
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { DiffView } from '../messages/tools/DiffView';
import { TurnCallsPanel } from './TurnCallsPanel';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { normalizeTextMediaType } from '../../utils/imageIngestion';
import { DialogShell } from '../dialogs/DialogShell';
import { FileTypeIcon } from '../FileTypeIcon';
import { PrPanelTabHost, PrPanelTabIcon } from '../pr-panel/PrPanelTabHost';
import type { PrPanelTabData } from '../pr-panel/pr-tab-persistence';
import {
  SubSessionsOverviewTabIcon,
  SubSessionsOverviewTabs,
  type SubSessionsOverviewPanelTabData,
  type SubSessionsOverviewTabContext,
} from '../overview/SubSessionsOverviewTabHost';
import { isSafeHref, Markdown } from '../messages/Markdown';
import {
  MarkdownSelectionMenu,
  PreviewInsertScope,
} from './MarkdownSelectionPrompt';
import { BtwMessage } from '../messages/BtwMessage';
import { explainDisplayLabel } from '../../utils/composerTasks';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  buildCron,
  describeCron,
  parseCronToBuilder,
  type BuilderState,
  type Frequency,
} from '../dialogs/scheduledTasksSchedule';
import { MediaArtifactPreview, canPreviewVideo } from './MediaArtifactPreview';
import { LocalFileActions } from './LocalFileActions';
import taskStyles from '../dialogs/ScheduledTasksDialog.module.css';
import {
  artifactKindLabel,
  canPreviewWorkspaceArtifact,
  delimitedPreviewKind,
  downloadWorkspaceFile,
  fileExtensionLabel,
  formatArtifactSize,
  getArtifactFreshnessKey,
  getArtifactLocation,
  getArtifactImageMimeType,
  getImageMimeTypeFromPath,
  getReviewDownloadMimeType,
  isAutomationSnapshotArtifact,
  isCodeReviewArtifact,
  isDownloadOnlyWorkspaceArtifact,
  isDelimitedTableFile,
  isDocxFile,
  isExcelFile,
  isHtmlArtifact,
  isMarkdownArtifact,
  isPdfArtifact,
  isWebPreviewSnapshotArtifact,
  MAX_WORKSPACE_FILE_BLOB_BYTES,
  normalizeArtifactMimeType,
  readWorkspaceFileAsBlob,
  loadArtifactPreviewBody,
  wrapArtifactPreview,
} from './artifactUtils';
import {
  displayPath,
  isDownloadableReviewFilePath,
  isRenderedFilePath,
  type TurnOutputFileChange,
  type TurnOutputFileDiff,
  type TurnOutputOpenRequest,
  type TurnOutputScheduledTask,
} from './TurnOutputs';
import { LineStats, sumLineStats } from './LineStats';
import styles from './ArtifactPanel.module.css';
import { SideTaskArchiveMenuItems } from './SideTaskArchiveMenuItems';
import { useSideTaskEmptyMenu } from './use-side-task-empty-menu';
import { CodeReviewArtifactDetail } from './CodeReviewArtifactDetail';
import {
  getDeliverableDetailFields,
  isArtifactContentReadBlocked,
  type WebShellSessionArtifact,
} from './session-artifact-contract';
import { ArtifactIcon } from './ArtifactIcon';
import {
  useWorkspaceFileDownload,
  WorkspaceFileDownloadFrame,
} from './WorkspaceFileDownloadBar';
import {
  canOpenArtifactWithoutWorkspace,
  canReadArtifactViaProvider,
  PdfAttachmentPreview,
  ProviderArtifactPreview,
} from './ProviderArtifactPreview';
import DocxPreview from './DocxPreview';
import DelimitedTablePreview from './DelimitedTablePreview';
import { SubagentDetail } from './SubagentDetail';
import { AgentWorkflow } from './AgentWorkflow';
import type { EnvironmentAgentTask } from '../panels/EnvironmentPanel';
import { SideTaskPanel } from './SideTaskPanel';
import { SessionStatusIcon } from '../sidebar/SessionStatusIcon';
import { useSideTaskStatus } from './use-side-task-status';
import { SessionPanel, type RemoteSessionTarget } from './SessionPanel';
import {
  useSubSessionStop,
  type SubSessionStopProps,
} from './use-sub-session-stop';
import { imageDownloadName } from './image-download-name';
import type { WebShellModelManagementOptions } from '../../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../../unavailableModels';
import {
  SessionWorkflowInspector,
  type SessionWorkflowGoalContext,
} from '../workflow/SessionWorkflowInspector';
import { TeamPanelTabHost, TeamPanelTabIcon } from '../team/TeamPanelTabHost';
import type { TeamPanelTabData } from '../team/team-tab-persistence';
import {
  SwarmPanelTabHost,
  SwarmPanelTabIcon,
} from '../swarm/SwarmPanelTabHost';
import type { SwarmPanelTabData } from '../swarm/swarm-tab-persistence';
import type { SessionWorkflowProjection } from '../workflow/session-workflow-model';
import type { TerminalBridge } from '../terminal/TerminalAi';
import type {
  FilePreviewLocation,
  TerminalLinkActions,
} from '../terminal/TerminalLinks';
import { TerminalPanel } from '../terminal/TerminalPanel';
import {
  TerminalManagerHost,
  terminalManagerEmptyActions,
  type TerminalScope,
  useTerminalManager,
} from './TerminalResources';
import { DaemonConnectionBanner } from '../DaemonConnectionBanner';
import { WebPreviewPanel } from '../preview/WebPreviewPanel';
import { SavedWebPreview } from '../preview/SavedWebPreview';
import type { WebPreviewState } from '../preview/web-preview';
import type { PreviewSources } from '../preview/web-preview-services';
import {
  ArtifactsListPanel,
  useArtifactsListFilter,
} from './ArtifactsListPanel';
import { UnifiedChangesPanel } from '../changes/UnifiedChangesPanel';
import {
  applyFilePreviewLocation,
  locatedPreviewKind,
} from './file-preview-location';
import { buildFileTree, type FileTreeNode } from './artifact-file-tree';
import { fileChangeOwnerSessionId } from './workspace-file-changes';
import { SessionAnalyticsTabPanel } from './SessionAnalyticsTabPanel';
import type { TrajectoryNavigation } from '../../trajectory/trajectory-links';
import type { TrajectoryPageLoader } from '../../trajectory/useTrajectoryWindow';
import type { ContextUsageControls } from '../../hooks/useContextUsageControls';
import {
  useArtifactWorkspaceTarget,
  resolveArtifactWorkspaceOwner,
  type ArtifactWorkspaceActions,
} from './useArtifactWorkspaceTarget';
import {
  daemonFilesPreviewInsertProps,
  resolveDaemonFilesPreviewScope,
  resolveDaemonFilesTabScope,
  type DaemonFileScope,
} from './daemon-workspace-files';
import {
  MonitorTaskDetail,
  ShellTaskDetail,
} from '../messages/TasksStatusMessage';

class FilePaneImportError extends Error {}

function fileImportFailed(error: unknown): never {
  throw new FilePaneImportError(
    error instanceof Error ? error.message : String(error),
  );
}

const loadWorkspaceFileBrowser = () =>
  import('./WorkspaceFileBrowser')
    .then((module) => ({ default: module.WorkspaceFileBrowser }))
    .catch(fileImportFailed);
const loadPierreFilePreview = () =>
  import('./PierreFilePreview').catch(fileImportFailed);
const SpreadsheetPreview = lazy(() => import('./SpreadsheetPreview'));
const WorkspacePdfRangePreview = lazy(
  () => import('./WorkspacePdfRangePreview'),
);

const MAX_REVIEW_SIDE_BY_SIDE_WIDTH = 700;
const MIN_PDF_RANGE_PREVIEW_BYTES = 4 * 1024 * 1024;
const FREQUENCIES: Frequency[] = [
  'daily',
  'weekdays',
  'weekly',
  'hourly',
  'minutes',
  'custom',
];
const MINUTE_INTERVALS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
const ignoreSideTaskCreated = (_tabId: string, _sessionId: string) => undefined;
const ignoreSideTaskTitleChange = (
  _tabId: string,
  _title: string,
  _fromFirstPrompt?: boolean,
) => undefined;
const rejectMissingSideTaskCreate = () =>
  Promise.reject(new Error('Side-task session creation is unavailable'));

export type ImageTabSource = {
  kind: 'attachment';
  attachmentId: string;
  sessionId?: string;
};

export type ArtifactPanelTab =
  | {
      id: string;
      kind: 'files';
      title: string;
      workspaceCwd: string;
      workspaceId?: string;
    }
  | (WebPreviewState & {
      id: string;
      kind: 'web_preview';
      title: string;
      liveSource?: string;
    })
  | {
      id: string;
      kind: 'source';
      title: string;
      source: SessionSource;
      sourceSessionId: string;
      workspaceCwd?: string;
      workspaceId?: string;
      owner: DaemonSessionOwnerSnapshot;
      sessionActions: DaemonSessionActions;
    }
  | {
      id: string;
      kind: 'review';
      title: string;
      workspaceCwd?: string;
      workspaceId?: string;
      changes?: readonly TurnOutputFileChange[];
      unfilteredChanges?: readonly TurnOutputFileChange[];
      selectedPath?: string;
      sourceTurnId?: string;
      sourceSessionId?: string;
      sourceToolCallIds?: readonly string[];
      initialScope?: 'turn' | 'uncommitted';
      scopeRequestId?: number;
      needsTurnHistory?: boolean;
      allowTurnFallback?: boolean;
    }
  | {
      id: string;
      kind: 'file';
      title: string;
      previewVersion?: number;
      location?: FilePreviewLocation;
      workspacePath: string;
      workspaceCwd?: string;
      workspaceId?: string;
      previewContent?: string;
      previewData?: Blob;
      previewMimeType?: string;
      previewOnly?: boolean;
      sourcePreview?: boolean;
      sourceSessionId?: string;
      /**
       * Set for attachment-backed previews so the tab can re-fetch its bytes
       * after a reload instead of persisting the Blob.
       */
      attachmentId?: string;
      loadError?: string;
    }
  | {
      id: string;
      kind: 'artifact';
      title: string;
      artifactId: string;
      workspaceCwd?: string;
      workspaceId?: string;
      sourceSessionId?: string;
      previewContent?: string;
    }
  | {
      id: string;
      kind: 'scheduled_task';
      title: string;
      task: TurnOutputScheduledTask;
      workspaceCwd?: string;
      workspaceId?: string;
      sourceSessionId?: string;
    }
  | {
      id: string;
      kind: 'image';
      title: string;
      src: string;
      alt?: string;
      /**
       * Where the image bytes come from, so the tab can be rehydrated after a
       * reload without persisting the data URL itself.
       */
      source?: ImageTabSource;
      loadError?: string;
    }
  | {
      id: string;
      kind: 'subagent';
      title: string;
      sessionId: string;
      rootToolCallId: string;
      rootTool: ACPToolCall;
      workspaceCwd?: string;
    }
  | {
      id: string;
      kind: 'pending';
      title: string;
      targetKind:
        | 'review'
        | 'artifact'
        | 'scheduled_task'
        | 'subagent'
        | 'monitor'
        | 'shell';
      sourceSessionId: string;
      sourceTurnId?: string;
      sourceToolCallIds?: readonly string[];
      initialScope?: 'turn' | 'uncommitted';
      artifactId?: string;
      selectedPath?: string;
      toolCallId?: string;
      rootToolCallId?: string;
      taskId?: string;
      workspaceCwd?: string;
      workspaceId?: string;
      loadError?: string;
    }
  | {
      id: string;
      kind: 'monitor';
      title: string;
      task: DaemonSessionMonitorTaskStatus;
      sessionId?: string;
      sessionActions?: DaemonSessionActions;
    }
  | {
      id: string;
      kind: 'shell';
      title: string;
      task: DaemonSessionShellTaskStatus;
      sessionId?: string;
      sessionActions?: DaemonSessionActions;
    }
  | {
      id: string;
      kind: 'side_task';
      title: string;
      sessionId?: string;
      parentSessionId: string;
      workspaceCwd?: string;
      nameFromFirstPrompt?: boolean;
      initialPrompt?: string;
    }
  | {
      /** Another session, shown read-only: where a `/send` message runs. */
      id: string;
      kind: 'session';
      title: string;
      sessionId: string;
      workspaceCwd: string;
      remote?: RemoteSessionTarget;
      /**
       * Sent a reply to this view's session, as the daemon recorded, so a
       * view locked to one workspace still shows it when it runs in another.
       */
      repliedHere?: boolean;
    }
  | {
      id: string;
      kind: 'terminal';
      title: string;
      workspaceCwd?: string;
      sessionId?: string;
      initialized?: boolean;
      selectedAt?: number;
      unavailable?: boolean;
    }
  | {
      id: string;
      kind: 'trajectory';
      title: string;
      sessionId: string;
      /**
       * Fetches transcript pages for `sessionId`. Not serialisable, so a
       * restored tab carries none until the host rewires it — the panel shows
       * its loading state until then.
       */
      loadPage?: TrajectoryPageLoader;
      historyGapRevision?: number;
    }
  | {
      id: string;
      kind: 'token_usage';
      title: string;
      sessionId?: string;
      sessionActions?: DaemonSessionActions;
      closeWithPane?: boolean;
    }
  | {
      id: string;
      kind: 'context_usage';
      title: string;
      sessionId: string;
      sessionActions?: DaemonSessionActions;
      closeWithPane?: boolean;
    }
  | {
      id: string;
      kind: 'artifacts';
      title: string;
      sessionId?: string;
    }
  | PrPanelTabData
  | {
      id: string;
      kind: 'workflow';
      title: string;
      sessionId?: string;
    }
  | TeamPanelTabData
  | SwarmPanelTabData
  | SubSessionsOverviewPanelTabData
  | {
      id: 'turn_calls';
      kind: 'turn_calls';
      title: string;
      sessionId?: string;
      promptLabel?: string;
      /** Id of the turn's leading user message, whose calls this tab lists. */
      turnId: string;
      recordId?: string;
      promptId?: string;
    };

type WorkspaceScopedArtifactPanelTab = Extract<
  ArtifactPanelTab,
  {
    kind: 'review' | 'file' | 'artifact' | 'scheduled_task' | 'pr';
  }
>;

function isWorkspaceScopedTab(
  tab: ArtifactPanelTab,
): tab is WorkspaceScopedArtifactPanelTab {
  return (
    tab.kind === 'review' ||
    tab.kind === 'file' ||
    tab.kind === 'artifact' ||
    tab.kind === 'scheduled_task' ||
    tab.kind === 'pr'
  );
}

function getArtifactPanelTabKind(
  tab: ArtifactPanelTab,
): Exclude<ArtifactPanelTab['kind'], 'pending'> {
  return tab.kind === 'pending' ? tab.targetKind : tab.kind;
}

export interface SideTaskListItem {
  sessionId: string;
  title: string;
  workspaceCwd?: string;
  updatedAt?: string;
  archivable?: boolean;
}

const DEFAULT_RIGHT_PANEL_ITEMS: readonly WebShellRightPanelItem[] = [
  'review',
  'sideTask',
  'changeOverview',
];

interface ArtifactPanelProps extends SubSessionStopProps {
  contextUsageControls?: Readonly<Record<string, ContextUsageControls>>;
  artifacts: readonly DaemonSessionArtifact[];
  /**
   * The session's own artifacts, matching the header count badge. The list tab
   * renders these rather than the panel-wide merged collection (which also
   * carries pane/open-time extras used for preview-tab icon lookup).
   */
  sessionArtifacts?: readonly DaemonSessionArtifact[];
  previewSources?: PreviewSources;
  artifactTurnId?: string;
  /** Open an artifact preview tab from the artifacts list tab. */
  onOpenArtifact?: (artifactId: string) => void;
  tabs: readonly ArtifactPanelTab[];
  activeTabId: string | null;
  reviewChanges: readonly TurnOutputFileChange[];
  selectedReviewPath: string | null;
  panelWidth?: number;
  workspaceCwd?: string;
  currentSessionId?: string;
  fileScope?: DaemonFileScope;
  currentModel?: string;
  loading?: boolean;
  restoring?: boolean;
  error?: string | null;
  onSelectTurnCallsPrompt?: (
    turnId: string,
    recordId?: string,
    promptId?: string,
    promptLabel?: string,
  ) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string, keepPanelOpen?: boolean) => void;
  onOpenFilePreview: (
    change: TurnOutputFileChange | string,
    workspaceCwd?: string,
    workspaceId?: string,
    filesTabId?: string,
  ) => void;
  /** Open a context-panel memory file in a read-only preview. */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  latestReviewAvailable?: boolean;
  onOpenLatestReview?: () => void;
  /**
   * Offer the delivery-unit change overview tab. Gated on an active workspace
   * (a cwd to scope it to), not on git-ness: a non-git workspace still opens
   * the tab, which reports that it is not a git repository.
   */
  changeOverviewAvailable?: boolean;
  onOpenChangeOverview?: () => void;
  /** Open an interactive terminal tab in this panel (shown as an empty-state action). */
  onOpenTerminal?: () => void;
  terminalScope?: TerminalScope;
  onCreateTerminal?: () => void;
  onRenameTerminal?: (id: string, title: string) => boolean | void;
  onTerminalUnavailable?: TerminalUnavailableHandler;
  onRestartTerminal?: (id: string) => void;
  onTerminalLive?: (id: string) => () => void;
  /** Open this session's trajectory tab (shown as an empty-state action). */
  onOpenTrajectory?: () => void;
  /**
   * Id of the tab `onOpenTrajectory` opens. Tabs can belong to other sessions
   * — split view opens one per pane, and a restored tab keeps the session it
   * was opened for — so the entry has to look for this session's tab rather
   * than for any trajectory tab at all.
   */
  trajectoryTabId?: string;
  trajectoryNavigation?: TrajectoryNavigation;
  onOpenFiles?: () => void;
  onReferenceFile?: (path: string) => void;
  tableComposer?: TableComposer;
  terminalBridge?: TerminalBridge;
  terminalLinks?: TerminalLinkActions;
  onOpenWebPreview?: (mode?: 'new') => void;
  onWebPreviewChange?: (tabId: string, state: WebPreviewState) => void;
  onInsertPreviewContext?: (text: string) => void;
  items?: readonly WebShellRightPanelItem[];
  sideTaskAvailable?: boolean;
  sideTaskLiveStateEnabled?: boolean;
  sideTasks?: readonly SideTaskListItem[];
  archivedSideTasks?: readonly SideTaskListItem[];
  sideTasksLoading?: boolean;
  sideTaskListError?: { retrying: boolean; retry: () => void };
  sideTaskArchiveLoadFailed?: boolean;
  sideTaskArchiveRetrying?: boolean;
  onRetrySideTaskArchive?: () => void;
  /** Disables New side task controls while daemon load admission is paused. */
  overloadPaused?: boolean;
  onCreateSideTask?: () => void;
  onOpenSideTask?: (sideTask: SideTaskListItem) => void;
  onArchiveSideTasks?: (
    sideTasks: readonly SideTaskListItem[],
  ) => void | Promise<void>;
  onUnarchiveSideTasks?: (
    sideTasks: readonly SideTaskListItem[],
  ) => void | Promise<void>;
  onSideTaskMenuOpen?: () => void;
  onCreateSideTaskSession?: (
    tabId: string,
    parentSessionId: string,
    title: string,
  ) => Promise<{ sessionId: string; displayName?: string }>;
  onSideTaskCreated?: (tabId: string, sessionId: string) => void;
  onSideTaskTitleChange?: (
    tabId: string,
    title: string,
    fromFirstPrompt?: boolean,
  ) => void;
  onSideTaskInitialPromptRefused?: (tabId: string) => void;
  onNestedRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onNestedArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenNestedSubagent?: (
    tool: ACPToolCall,
    sessionId: string,
    workspaceCwd?: string,
  ) => void;
  agentTasks?: readonly EnvironmentAgentTask[];
  /** The background task shown in the active tab, when it can be explained. */
  explainTask?: DaemonSessionTaskWithWorkflowStatus | null;
  onExplainTask?: (task: DaemonSessionTaskWithWorkflowStatus) => void;
  /** A pending/settled task explanation to mirror in place (taskId-matched). */
  taskExplanation?: {
    messageId: string;
    taskId: string;
    question: string;
    answer: string;
    isPending: boolean;
  } | null;
  agentTraceLoading?: boolean;
  agentTraceError?: string;
  onOpenWorkflowAgent?: (task: EnvironmentAgentTask) => void;
  onError?: (error: unknown, fallback: string) => void;
  sessionWorkflowEnabled?: boolean;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  workflow?: {
    todos: readonly TodoItem[];
    tools: readonly ACPToolCall[];
    tasks: readonly DaemonSessionTaskStatus[];
    /** Shared per-render projection; also feeds the cockpit and its graph. */
    projection?: SessionWorkflowProjection;
    artifacts: readonly DaemonSessionArtifact[];
    selectedTodoId?: string;
    onSelectedTodoIdChange: (todoId: string | undefined) => void;
    onExpandGraph: () => void;
    onOpenSubagent: (tool: ACPToolCall) => void;
    onOpenArtifact?: (artifactId: string) => void;
    canvasMode?: boolean;
    goalContext?: SessionWorkflowGoalContext;
  };
  teamPanelMessages?: readonly Message[];
  onOpenTeamMemberSession?: (target: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
  subSessionsOverview?: SubSessionsOverviewTabContext;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  liveSessionScheduledTasks?: ReadonlyMap<
    string,
    DaemonSessionScheduledTaskStatus
  >;
  /** Owner of the live snapshot; other sessions must not borrow it. */
  liveSessionScheduledTasksOwnerSessionId?: string;
  liveDurableScheduledTasks?: readonly SessionDurableScheduledTask[];
  /** Workspace covered by `hasLiveDurableScheduledSnapshot` (`null` = primary). */
  liveDurableScheduledTasksWorkspaceId?: string | null;
  confirmedDeletedDurableTaskKeys?: ReadonlySet<string>;
  confirmedCancelledSessionTaskIds?: ReadonlySet<string>;
  hasLiveDurableScheduledSnapshot?: boolean;
  hasLiveSessionScheduledSnapshot?: boolean;
  onCancelSessionScheduledTask?: (
    taskId: string,
    source?: 'cron' | 'wakeup',
  ) => Promise<boolean>;
  onSessionScheduledTaskStopped?: (
    taskId: string,
    sourceSessionId?: string,
    source?: 'cron' | 'wakeup',
  ) => void;
  onDurableScheduledTaskDeleted?: (
    id: string,
    workspaceId: string | undefined,
    sourceSessionId: string | undefined,
  ) => void;
  onScheduledTasksMutated?: () => void;
  deferSubagentMount?: boolean;
  onClose: () => void;
  variant?: 'docked' | 'drawer';
  handoffFocusRef?: React.RefObject<HTMLButtonElement | null>;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
}

function WorkspaceFilesPane({
  tab,
  fileScope,
  workspaceCwd,
  onOpenFilePreview,
  onReferenceFile,
  onClose,
}: {
  onClose: () => void;
  tab: Extract<ArtifactPanelTab, { kind: 'files' }>;
} & Pick<
  ArtifactPanelProps,
  'workspaceCwd' | 'onOpenFilePreview' | 'onReferenceFile' | 'fileScope'
>) {
  const { t, language } = useI18n();
  const daemonTarget = useDaemonTargetOptional();
  const WorkspaceFileBrowser = useMemo(
    () => lazy(loadWorkspaceFileBrowser),
    [],
  );
  const PierreFilePreview = useMemo(() => lazy(loadPierreFilePreview), []);
  const { capabilities } = useWorkspace();
  const target = useArtifactWorkspaceTarget(tab.workspaceCwd, fileScope);
  const actions =
    target?.workspaceId === tab.workspaceId ? target?.actions : undefined;
  if (!actions) {
    return (
      <div className={styles.empty} role="alert">
        {t('workspace.notFoundDescription')}
      </div>
    );
  }
  const failure = (error: Error, reset: () => void) => {
    // Browsers cache rejected module imports too; only a page reload clears
    // that cache. Renderer errors can remount locally without losing the tree.
    const reload = error instanceof FilePaneImportError;
    const canReload = () =>
      Boolean(
        daemonTarget &&
          (!daemonTarget.activeToken || hasReloadSurvivableDaemonToken()),
      );
    if (reload && !canReload())
      return (
        <div role="alert" className={styles.empty}>
          <p>{t('files.loadFailed')}</p>
          <p>{t('files.reloadUnavailable')}</p>
          <Button onClick={onClose}>{t('files.close')}</Button>
        </div>
      );
    return (
      <RootErrorFallback
        error={error}
        language={language}
        retryMode={reload ? 'reload' : 'reset'}
        onRetry={
          reload
            ? () => {
                if (canReload()) window.location.reload();
                else onClose();
              }
            : reset
        }
      />
    );
  };
  return (
    <ErrorBoundary label="workspace file browser" fallback={failure}>
      <Suspense
        fallback={
          <div className={`${styles.empty} text-center`} role="status">
            {t('common.loading')}
          </div>
        }
      >
        <WorkspaceFileBrowser
          key={fileScope?.query ?? tab.id}
          workspaceCwd={fileScope?.cwd ?? tab.workspaceCwd}
          actions={actions}
          edit={target?.edit}
          maxUploadBytes={capabilities?.limits?.maxWorkspaceFileUploadBytes}
          onOpenPreview={(path) =>
            onOpenFilePreview(
              path,
              tab.workspaceCwd,
              tab.workspaceId,
              fileScope?.id,
            )
          }
          onReferenceFile={
            tab.workspaceCwd === workspaceCwd ? onReferenceFile : undefined
          }
          renderPreview={(path, source, version) => (
            <WorkspaceFilePreview
              key={`${path}:${source}:${version}`}
              workspacePath={path}
              workspaceCwd={fileScope?.cwd ?? tab.workspaceCwd}
              artifactVersion={String(version)}
              workspaceActions={actions}
              previewKind={source ? 'source' : undefined}
              sourceRenderer={(content) => (
                <ErrorBoundary
                  label="workspace file source"
                  resetKeys={[path]}
                  fallback={failure}
                >
                  <Suspense
                    fallback={
                      <div className={styles.empty}>{t('common.loading')}</div>
                    }
                  >
                    <PierreFilePreview path={path} content={content} />
                  </Suspense>
                </ErrorBoundary>
              )}
            />
          )}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

export function ArtifactPanel({
  contextUsageControls,
  artifacts,
  sessionArtifacts,
  previewSources,
  artifactTurnId,
  onOpenArtifact,
  tabs,
  activeTabId,
  reviewChanges,
  selectedReviewPath,
  panelWidth,
  workspaceCwd,
  currentSessionId,
  fileScope,
  currentModel,
  loading,
  restoring = false,
  error,
  onSelectTab,
  onSelectTurnCallsPrompt,
  onCloseTab,
  onOpenFilePreview,
  onOpenMemoryFile,
  latestReviewAvailable = false,
  onOpenLatestReview,
  changeOverviewAvailable = false,
  onOpenChangeOverview,
  onOpenTerminal,
  terminalScope,
  onCreateTerminal,
  onRenameTerminal,
  onTerminalUnavailable,
  onRestartTerminal,
  onTerminalLive,
  onOpenTrajectory,
  trajectoryTabId,
  trajectoryNavigation,
  onOpenFiles,
  onReferenceFile,
  tableComposer,
  terminalBridge,
  terminalLinks,
  onOpenWebPreview,
  onWebPreviewChange,
  onInsertPreviewContext,
  items = DEFAULT_RIGHT_PANEL_ITEMS,
  sideTaskAvailable = false,
  sideTaskLiveStateEnabled = false,
  sideTasks = [],
  archivedSideTasks = [],
  sideTasksLoading = false,
  sideTaskListError,
  sideTaskArchiveLoadFailed = false,
  sideTaskArchiveRetrying = false,
  onRetrySideTaskArchive,
  overloadPaused = false,
  onCreateSideTask,
  onOpenSideTask,
  onArchiveSideTasks,
  onUnarchiveSideTasks,
  onSideTaskMenuOpen,
  onCreateSideTaskSession,
  onSideTaskCreated,
  onSideTaskTitleChange,
  onSideTaskInitialPromptRefused,
  onNestedRightPanelOpen,
  onNestedArtifactsChange,
  onOpenNestedSubagent,
  agentTasks = [],
  subSessionTasks = [],
  onCancelSubSession,
  cancellingSubSessionIds,
  explainTask,
  onExplainTask,
  taskExplanation,
  agentTraceLoading = false,
  agentTraceError,
  onOpenWorkflowAgent,
  onError,
  sessionWorkflowEnabled,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  workflow,
  teamPanelMessages,
  onOpenTeamMemberSession,
  subSessionsOverview,
  onImageIngestionNotice,
  liveSessionScheduledTasks,
  liveSessionScheduledTasksOwnerSessionId,
  liveDurableScheduledTasks,
  liveDurableScheduledTasksWorkspaceId,
  confirmedDeletedDurableTaskKeys,
  confirmedCancelledSessionTaskIds,
  hasLiveDurableScheduledSnapshot = false,
  hasLiveSessionScheduledSnapshot = false,
  onCancelSessionScheduledTask,
  onSessionScheduledTaskStopped,
  onDurableScheduledTaskDeleted,
  onScheduledTasksMutated,
  deferSubagentMount = false,
  onClose,
  variant = 'docked',
  handoffFocusRef,
  fullscreen = false,
  onToggleFullscreen,
}: ArtifactPanelProps) {
  const { t } = useI18n();
  const manager = useTerminalManager(terminalScope);
  const workspace = useWorkspace();
  const filesOwner = resolveArtifactWorkspaceOwner(
    workspace.capabilities,
    workspaceCwd,
  );
  const [sideTaskMenuOpen, setSideTaskMenuOpen] = useState(false);
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string>();
  const sideTaskMenuCloseTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const openSideTaskMenu = useCallback(() => {
    if (sideTaskMenuCloseTimerRef.current) {
      clearTimeout(sideTaskMenuCloseTimerRef.current);
      sideTaskMenuCloseTimerRef.current = null;
    }
    setSideTaskMenuOpen(true);
  }, []);
  const scheduleSideTaskMenuClose = useCallback(() => {
    if (sideTaskMenuCloseTimerRef.current) {
      clearTimeout(sideTaskMenuCloseTimerRef.current);
    }
    sideTaskMenuCloseTimerRef.current = setTimeout(() => {
      setSideTaskMenuOpen(false);
      sideTaskMenuCloseTimerRef.current = null;
    }, 120);
  }, []);
  const sideTaskMenu = useSideTaskEmptyMenu({
    items,
    sideTaskAvailable,
    canCreateSideTask: Boolean(onCreateSideTask),
    sideTasks,
    archivedSideTasks,
    sideTaskListError,
    sideTaskArchiveLoadFailed,
    sideTaskArchiveRetrying,
    restoring,
    tabs,
    overloadPaused,
    sideTaskEntryDisabled: sideTasksLoading || overloadPaused,
    sessionKey: `${currentSessionId ?? ''}\0${workspaceCwd}`,
    open: sideTaskMenuOpen,
    setOpen: setSideTaskMenuOpen,
    onOpen: onSideTaskMenuOpen,
  });
  useEffect(
    () => () => {
      if (sideTaskMenuCloseTimerRef.current) {
        clearTimeout(sideTaskMenuCloseTimerRef.current);
      }
    },
    [],
  );
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const { showStop, stopDisabled, cancelActiveSubSession } = useSubSessionStop({
    activeTab,
    tasks: subSessionTasks,
    onCancelSubSession,
    cancellingSubSessionIds,
  });
  const artifactsTabScopeKey =
    activeTab?.kind === 'artifacts'
      ? `${workspaceCwd ?? ''}:${activeTab.id}`
      : '';
  const artifactListFilterProps = useArtifactsListFilter(
    artifactsTabScopeKey,
    currentSessionId ?? '',
  );
  const {
    status: sideTaskStatus,
    onStatus,
    onCancelled,
  } = useSideTaskStatus(
    workspace.client,
    workspaceCwd,
    sideTaskAvailable ? currentSessionId : undefined,
    sideTaskLiveStateEnabled,
    activeTab,
  );
  const liveSnapshotBelongsToActiveTask =
    activeTab?.kind !== 'scheduled_task' ||
    !activeTab.sourceSessionId ||
    !liveSessionScheduledTasksOwnerSessionId ||
    activeTab.sourceSessionId === liveSessionScheduledTasksOwnerSessionId;
  const sourceHtmlPreview =
    activeTab?.kind === 'file' &&
    activeTab.sourcePreview &&
    (/\.html?$/i.test(activeTab.workspacePath) ||
      normalizeArtifactMimeType(
        activeTab.previewMimeType || activeTab.previewData?.type,
      ) === 'text/html');
  const canPreviewAttachment =
    activeTab?.kind === 'file' &&
    activeTab.previewOnly === true &&
    !sourceHtmlPreview &&
    /\.(?:html?|md|markdown)$/i.test(activeTab.workspacePath) &&
    (activeTab.previewContent !== undefined ||
      !activeTab.previewData ||
      Boolean(
        normalizeTextMediaType(
          activeTab.previewMimeType || activeTab.previewData.type,
          activeTab.workspacePath,
        ),
      ));
  const attachmentPreview = previewAttachmentId === activeTab?.id;
  const hasTurnChangesItem = items.includes('review');
  const showTurnChanges =
    hasTurnChangesItem ||
    (activeTab?.kind === 'review' && activeTab.allowTurnFallback === true);
  const hasGitChangesItem =
    items.includes('changeOverview') &&
    changeOverviewAvailable &&
    Boolean(onOpenChangeOverview);
  const hasChangesEntry = hasTurnChangesItem || hasGitChangesItem;
  const showChangesMenuItem =
    hasChangesEntry && !tabs.some((tab) => tab.id === 'review');
  const openChangesHandler = hasGitChangesItem
    ? onOpenChangeOverview
    : onOpenLatestReview;
  const changesEntryDisabled = hasGitChangesItem
    ? false
    : !latestReviewAvailable || !onOpenLatestReview;
  const changesEmptyHint =
    hasTurnChangesItem && hasGitChangesItem
      ? t('changes.unifiedDescription')
      : hasGitChangesItem
        ? t('changeOverview.description')
        : t('turnOutputs.reviewLatest');
  const hasArchivableSideTasks = sideTasks.some(
    (sideTask) => sideTask.archivable === true,
  );
  const terminalMenuAction = onCreateTerminal ?? onOpenTerminal;
  const rename = useTerminalRename(activeTab, onRenameTerminal);
  const showWebPreviewMenuItem =
    items.includes('webPreview') && Boolean(onOpenWebPreview);
  const hasBlankPreview = tabs.some(
    (tab) => tab.kind === 'web_preview' && !tab.url,
  );
  const showTrajectoryMenuItem =
    items.includes('trajectory') &&
    Boolean(onOpenTrajectory) &&
    !tabs.some((tab) => tab.id === trajectoryTabId);
  const showFilesMenuItem =
    items.includes('files') &&
    Boolean(onOpenFiles) &&
    !tabs.some(
      (tab) =>
        tab.kind === 'files' &&
        (!fileScope || tab.id === fileScope.id) &&
        tab.workspaceCwd === workspaceCwd &&
        tab.workspaceId === filesOwner?.id,
    );
  const { artifactsProvider } = useWebShellCustomization();
  const activeWorkspaceIdentity =
    activeTab && isWorkspaceScopedTab(activeTab)
      ? {
          workspaceCwd: activeTab.workspaceCwd,
          workspaceId: activeTab.workspaceId,
        }
      : undefined;
  const activePreview = resolveDaemonFilesPreviewScope(activeTab, fileScope);
  const activeWorkspaceTarget = useArtifactWorkspaceTarget(
    activeWorkspaceIdentity?.workspaceCwd,
    activePreview.targetScope,
  );
  const activeWorkspaceActions =
    activeWorkspaceTarget?.workspaceId ===
      activeWorkspaceIdentity?.workspaceId ||
    (activeTab?.kind === 'scheduled_task' &&
      activeWorkspaceTarget?.primary === true &&
      activeWorkspaceIdentity?.workspaceId === undefined)
      ? activeWorkspaceTarget?.actions
      : undefined;
  const probeWorkspaceGitRoot = useMemo(() => {
    if (!activeWorkspaceActions) return undefined;
    return async () => {
      try {
        const stat = await activeWorkspaceActions.stat('.git');
        return stat.type === 'file' || stat.type === 'directory';
      } catch {
        return false;
      }
    };
  }, [activeWorkspaceActions]);
  const activeTabArtifact =
    activeTab?.kind === 'artifact'
      ? artifacts.find((item) => item.id === activeTab.artifactId)
      : undefined;

  const localFilePath =
    activeTab?.kind === 'file' &&
    !activeTab.previewOnly &&
    !activeTab.previewData &&
    !activeTab.attachmentId &&
    activeTab.previewContent === undefined
      ? activeTab.workspacePath
      : activeTabArtifact &&
          !canPreviewVideo(activeTabArtifact) &&
          canPreviewWorkspaceArtifact(activeTabArtifact) &&
          !isArtifactContentReadBlocked(
            activeTabArtifact as WebShellSessionArtifact,
          ) &&
          (activeTabArtifact.status === 'available' ||
            activeTabArtifact.status === 'changed')
        ? activeTabArtifact.workspacePath
        : undefined;

  const renderTabIcon = (tab: ArtifactPanelTab): ReactNode => {
    const kind = getArtifactPanelTabKind(tab);
    return kind === 'review' ? (
      <TabReviewIcon />
    ) : tab.kind === 'files' ? (
      <FilesIcon className={styles.tabIconSvg} />
    ) : tab.kind === 'workflow' ? (
      <NetworkIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'team' ? (
      <TeamPanelTabIcon className={styles.tabIconSvg} />
    ) : tab.kind === 'swarm' ? (
      <SwarmPanelTabIcon className={styles.tabIconSvg} />
    ) : tab.kind === 'file' ? (
      <FileTypeIcon
        name={tab.workspacePath}
        className={styles.tabIconSvg}
        strokeWidth={1.6}
      />
    ) : kind === 'artifact' ? (
      <ArtifactIcon
        artifact={artifacts.find(
          (artifact) => 'artifactId' in tab && artifact.id === tab.artifactId,
        )}
        className={styles.tabIconSvg}
      />
    ) : kind === 'subagent' ? (
      <TabSubagentIcon />
    ) : kind === 'monitor' ? (
      <SquareActivityIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : kind === 'shell' ? (
      <SquareTerminalIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : kind === 'side_task' ? (
      <MessageCirclePlusIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'web_preview' ? (
      <GlobeIcon className={styles.tabIconSvg} />
    ) : tab.kind === 'terminal' ? (
      <SquareTerminalIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : kind === 'image' ? (
      <ImageIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'context_usage' ? (
      <LayersIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'token_usage' ? (
      <GaugeIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'artifacts' ? (
      <PackageIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'turn_calls' ? (
      <WrenchIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'trajectory' ? (
      <ListTreeIcon className={styles.tabIconSvg} strokeWidth={1.6} />
    ) : tab.kind === 'pr' ? (
      <PrPanelTabIcon state={tab.prState} className={styles.tabIconSvg} />
    ) : tab.kind === 'sub_sessions' ? (
      <SubSessionsOverviewTabIcon className={styles.tabIconSvg} />
    ) : (
      <TabScheduledTaskIcon />
    );
  };
  const tabDescriptors: RightPanelTabDescriptor[] = tabs.map((tab) => {
    const status = tab.kind === 'side_task' && sideTaskStatus(tab);
    if (status) {
      return {
        id: tab.id,
        title: `${tab.title} · ${status.label}`,
        icon: <SessionStatusIcon {...status} decorative />,
      };
    }
    return {
      id: tab.id,
      title:
        tab.kind === 'turn_calls'
          ? t('turnCalls.title')
          : tab.kind === 'sub_sessions'
            ? t('environment.subSessions')
            : tab.kind === 'review' && !tab.title
              ? t('turnOutputs.review')
              : tab.title,
      closeLabel:
        tab.kind === 'terminal'
          ? `${t('terminal.tabs.close')}: ${tab.title}`
          : undefined,
      icon: tab.kind === 'session' ? undefined : renderTabIcon(tab),
      iconClassName:
        getArtifactPanelTabKind(tab) === 'artifact'
          ? styles.tabArtifactIcon
          : undefined,
    };
  });
  const menuEntries: RightPanelMenuEntry[] = [
    ...(showFilesMenuItem
      ? [
          {
            key: 'files',
            icon: <FilesIcon />,
            label: t('files.title'),
            onSelect: onOpenFiles,
          },
        ]
      : []),
    ...(showChangesMenuItem
      ? [
          {
            key: 'review',
            icon: <TabReviewIcon />,
            label: t('turnOutputs.review'),
            disabled: changesEntryDisabled,
            onSelect: openChangesHandler,
          },
        ]
      : []),
    ...(showChangesMenuItem && sideTaskMenu.showSideTaskMenuItems
      ? [{ key: 'sep-review-side-task', separator: true as const }]
      : []),
    ...(sideTaskMenu.showSideTaskMenuItems
      ? [
          {
            key: 'sideTask',
            icon: (
              <MessageCirclePlusIcon
                className={styles.sideTaskNewIcon}
                strokeWidth={1.6}
                aria-hidden="true"
              />
            ),
            label: t('sideTask.create'),
            disabled: sideTasksLoading || overloadPaused,
            onSelect: onCreateSideTask,
          },
        ]
      : []),
    ...(terminalMenuAction &&
    (showChangesMenuItem || sideTaskMenu.showSideTaskMenuItems)
      ? [{ key: 'sep-terminal', separator: true as const }]
      : []),
    ...(terminalMenuAction
      ? [
          {
            key: 'terminal',
            icon: (
              <SquareTerminalIcon
                className={styles.sideTaskNewIcon}
                strokeWidth={1.6}
                aria-hidden="true"
              />
            ),
            label: onCreateTerminal
              ? t('terminal.tabs.new')
              : t('terminal.title'),
            onSelect: () => terminalMenuAction(),
          },
        ]
      : []),
    ...(manager.item ? [manager.item] : []),
    ...rename.items,
    ...(showWebPreviewMenuItem
      ? [
          {
            key: 'webPreview',
            icon: <GlobeIcon className={styles.sideTaskNewIcon} />,
            label: t(hasBlankPreview ? 'webPreview.reuse' : 'webPreview.title'),
            onSelect: () => onOpenWebPreview?.(),
          },
          ...(hasBlankPreview
            ? [
                {
                  key: 'newWebPreview',
                  icon: <GlobeIcon className={styles.sideTaskNewIcon} />,
                  label: t('webPreview.new'),
                  onSelect: () => onOpenWebPreview?.('new'),
                },
              ]
            : []),
        ]
      : []),
    ...(showTrajectoryMenuItem
      ? [
          {
            key: 'trajectory',
            icon: (
              <ListTreeIcon
                className={styles.sideTaskNewIcon}
                strokeWidth={1.6}
                aria-hidden="true"
              />
            ),
            label: t('trajectory.title'),
            onSelect: () => onOpenTrajectory?.(),
          },
        ]
      : []),
  ];
  const emptyActions: RightPanelEmptyAction[] = [
    ...(items.includes('files')
      ? [
          {
            key: 'files',
            icon: <FilesIcon />,
            title: t('files.title'),
            hint: t('files.description'),
            disabled: !onOpenFiles,
            onSelect: onOpenFiles,
          },
        ]
      : []),
    ...(hasChangesEntry
      ? [
          {
            key: 'review',
            icon: <TabReviewIcon />,
            title: t('turnOutputs.review'),
            hint: changesEmptyHint,
            disabled: changesEntryDisabled,
            onSelect: openChangesHandler,
          },
        ]
      : []),
    ...(items.includes('sideTask') && sideTaskAvailable && onCreateSideTask
      ? [
          !sideTaskMenu.hasSideTaskMenu
            ? {
                key: sideTaskMenu.entryKey,
                sideTaskEntry: true,
                autoFocus: sideTaskMenu.shouldFocusEntry,
                icon: <MessageCirclePlusIcon strokeWidth={1.6} />,
                title: t('sideTask.title'),
                hint: t('sideTask.description'),
                disabled: sideTasksLoading || overloadPaused,
                busy: sideTasksLoading,
                onSelect: onCreateSideTask,
              }
            : {
                key: 'sideTask',
                node: (
                  <DropdownMenu
                    open={sideTaskMenuOpen}
                    onOpenChange={setSideTaskMenuOpen}
                    modal={false}
                  >
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className={styles.emptyAction}
                        aria-expanded={sideTaskMenuOpen}
                        autoFocus={sideTaskMenu.shouldFocusEntry}
                        data-side-task-entry
                        onMouseEnter={openSideTaskMenu}
                        onMouseLeave={scheduleSideTaskMenuClose}
                      >
                        <span
                          className={styles.emptyActionIcon}
                          aria-hidden="true"
                        >
                          <MessageCirclePlusIcon strokeWidth={1.6} />
                        </span>
                        <span className={styles.emptyActionTitle}>
                          {t('sideTask.title')}
                        </span>
                        <span
                          className={styles.emptyActionHint}
                          data-error={
                            sideTaskMenu.listError ? 'true' : undefined
                          }
                          title={sideTaskMenu.listError}
                        >
                          {sideTaskMenu.listError ?? t('sideTask.description')}
                        </span>
                        <ChevronRightIcon
                          className={styles.emptyActionChevron}
                          strokeWidth={1.6}
                          aria-hidden="true"
                        />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="end"
                      className="w-80"
                      data-side-task-entry
                      onMouseEnter={openSideTaskMenu}
                      onMouseLeave={scheduleSideTaskMenuClose}
                    >
                      {sideTaskMenu.retryItem}
                      {sideTasks.map((sideTask) => {
                        const status = sideTaskStatus(sideTask);
                        const content = (
                          <>
                            {status && <SessionStatusIcon {...status} />}
                            <span className={styles.sideTaskListTitle}>
                              {sideTask.title}
                            </span>
                            {sideTask.updatedAt && (
                              <span className={styles.sideTaskListTime}>
                                {formatRelativeTime(sideTask.updatedAt, t)}
                              </span>
                            )}
                          </>
                        );
                        if (!onArchiveSideTasks) {
                          return (
                            <DropdownMenuItem
                              key={sideTask.sessionId}
                              onSelect={() => onOpenSideTask?.(sideTask)}
                            >
                              {content}
                            </DropdownMenuItem>
                          );
                        }
                        return (
                          <DropdownMenuSub key={sideTask.sessionId}>
                            <DropdownMenuSubTrigger>
                              {content}
                            </DropdownMenuSubTrigger>
                            <DropdownMenuSubContent
                              onMouseEnter={openSideTaskMenu}
                              onMouseLeave={scheduleSideTaskMenuClose}
                            >
                              <DropdownMenuItem
                                onSelect={() => onOpenSideTask?.(sideTask)}
                              >
                                <EyeIcon />
                                {t('common.open')}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                disabled={sideTask.archivable !== true}
                                title={
                                  sideTask.archivable === true
                                    ? undefined
                                    : t('sideTask.archiveUnavailable')
                                }
                                onSelect={() => {
                                  void onArchiveSideTasks([sideTask]);
                                }}
                              >
                                <ArchiveIcon />
                                {t('sidebar.archive')}
                              </DropdownMenuItem>
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        );
                      })}
                      {onArchiveSideTasks && sideTasks.length > 0 && (
                        <DropdownMenuSeparator key="archive-sep" />
                      )}
                      {onArchiveSideTasks && sideTasks.length > 0 && (
                        <DropdownMenuItem
                          key="archive-completed"
                          disabled={!hasArchivableSideTasks}
                          onSelect={() => {
                            void onArchiveSideTasks(sideTasks);
                          }}
                        >
                          <ArchiveIcon />
                          <span className={styles.sideTaskListTitle}>
                            {t('sideTask.archiveCompleted')}
                          </span>
                        </DropdownMenuItem>
                      )}
                      <SideTaskArchiveMenuItems
                        key="archive-items"
                        archivedSideTasks={archivedSideTasks}
                        hasActiveSideTasks={sideTasks.length > 0}
                        loadFailed={sideTaskArchiveLoadFailed}
                        retrying={sideTaskArchiveRetrying}
                        onRetry={onRetrySideTaskArchive}
                        onUnarchiveSideTasks={onUnarchiveSideTasks}
                        onMouseEnter={openSideTaskMenu}
                        onMouseLeave={scheduleSideTaskMenuClose}
                      />
                      {sideTasks.length > 0 && (
                        <DropdownMenuSeparator key="newSep" />
                      )}
                      <DropdownMenuItem
                        key="new"
                        disabled={sideTasksLoading || overloadPaused}
                        onSelect={onCreateSideTask}
                      >
                        <CirclePlusIcon
                          className={styles.sideTaskNewIcon}
                          strokeWidth={1.6}
                          aria-hidden="true"
                        />
                        <span className={styles.sideTaskListTitle}>
                          {t('sideTask.new')}
                        </span>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ),
              },
        ]
      : []),
    ...(showWebPreviewMenuItem
      ? [
          {
            key: 'webPreview',
            icon: <GlobeIcon strokeWidth={1.6} />,
            title: t('webPreview.title'),
            hint: t('webPreview.openHint'),
            testId: 'right-panel-open-web-preview',
            chevronStrokeWidth: 2,
            onSelect: () => onOpenWebPreview?.(),
          },
        ]
      : []),
    ...(showTrajectoryMenuItem
      ? [
          {
            key: 'trajectory',
            icon: <ListTreeIcon strokeWidth={1.6} />,
            title: t('trajectory.title'),
            hint: t('trajectory.description'),
            testId: 'right-panel-open-trajectory',
            chevronStrokeWidth: 2,
            onSelect: () => onOpenTrajectory?.(),
          },
        ]
      : []),
    ...(onOpenTerminal
      ? [
          {
            key: 'terminal',
            icon: <SquareTerminalIcon strokeWidth={1.6} />,
            title: t('terminal.title'),
            hint: t('terminal.open'),
            onSelect: () => onOpenTerminal(),
          },
        ]
      : []),
    ...terminalManagerEmptyActions(manager),
  ];

  const panelComposer =
    !restoring &&
    matchesTableOwner(activeTab, filesOwner, currentSessionId) &&
    (activeTab?.kind === 'files' || activeWorkspaceActions)
      ? tableComposer
      : undefined;
  const panel = (
    <RightPanelShell
      tabs={tabDescriptors}
      activeTabId={activeTabId}
      onSelectTab={onSelectTab}
      onCloseTab={onCloseTab}
      addButtonRef={manager.addButtonRef}
      handoffFocusRef={handoffFocusRef}
      onAddMenuCloseAutoFocus={manager.onMenuCloseAutoFocus}
      menuEntries={menuEntries}
      menuTriggerRef={rename.menuTriggerRef}
      emptyActions={emptyActions}
      headerLeading={
        showStop || (explainTask && onExplainTask) ? (
          <>
            {showStop && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={stopDisabled}
                onClick={() => void cancelActiveSubSession()}
              >
                {t('tasks.action.stop')}
              </Button>
            )}
            {explainTask && onExplainTask && (
              <button
                type="button"
                className={styles.iconButton}
                aria-label={t('tasks.explain.aria', {
                  label: explainDisplayLabel(explainTask.label),
                })}
                title={t('tasks.explain.tooltip')}
                data-testid="artifact-panel-explain"
                onClick={() => onExplainTask(explainTask)}
              >
                <CircleHelpIcon className={styles.toolbarIcon} aria-hidden />
              </button>
            )}
          </>
        ) : undefined
      }
      banner={<DaemonConnectionBanner />}
      explain={
        taskExplanation &&
        explainTask &&
        taskExplanation.taskId === explainTask.id ? (
          <BtwMessage
            key={taskExplanation.messageId}
            question={taskExplanation.question}
            answer={taskExplanation.answer}
            isPending={taskExplanation.isPending}
            hidePrefix
            hideShortcuts
          />
        ) : undefined
      }
      bodyClassName={
        activeTab?.kind === 'side_task' ||
        activeTab?.kind === 'files' ||
        activeTab?.kind === 'sub_sessions'
          ? styles.bodySideTask
          : undefined
      }
      restoring={restoring}
      panelWidth={panelWidth}
      variant={variant}
      fullscreen={fullscreen}
      onToggleFullscreen={onToggleFullscreen}
      onClose={onClose}
    >
      <PreviewInsertScope
        {...daemonFilesPreviewInsertProps(
          activeTab,
          activePreview.matching,
          workspaceCwd,
        )}
        onInsertContext={onInsertPreviewContext}
      >
        {tabs
          .filter((tab) => tab.kind === 'web_preview')
          .map((tab) => (
            <div
              key={tab.id}
              className="h-full"
              hidden={tab.id !== activeTab?.id}
            >
              <WebPreviewPanel
                state={tab}
                previewSources={
                  tab.id === activeTab?.id ? previewSources : undefined
                }
                onChange={(state) => onWebPreviewChange?.(tab.id, state)}
                onInsertContext={onInsertPreviewContext}
              />
            </div>
          ))}
        {tabs
          .filter((tab) => tab.kind === 'files')
          .map((tab) => {
            const boundScope = resolveDaemonFilesTabScope(fileScope, tab);
            return (
              <div
                key={tab.id}
                className="h-full"
                hidden={tab.id !== activeTab?.id}
              >
                <PreviewInsertScope
                  tab={
                    boundScope ? { ...tab, workspaceCwd: boundScope.cwd } : tab
                  }
                  workspaceCwd={boundScope ? boundScope.cwd : workspaceCwd}
                  onInsertContext={onInsertPreviewContext}
                >
                  <TableComposerProvider
                    value={panelComposer}
                    blocked={tab !== activeTab}
                  >
                    <WorkspaceFilesPane
                      fileScope={boundScope}
                      onClose={() => onCloseTab(tab.id)}
                      tab={tab}
                      workspaceCwd={workspaceCwd}
                      onOpenFilePreview={onOpenFilePreview}
                      onReferenceFile={onReferenceFile}
                    />
                  </TableComposerProvider>
                </PreviewInsertScope>
              </div>
            );
          })}
        <SubSessionsOverviewTabs
          tabs={tabs}
          activeTabId={activeTab?.id}
          context={subSessionsOverview}
          onCloseTab={onCloseTab}
        />
        {tabs
          .filter((tab) => tab.kind === 'terminal')
          .map((tab) => (
            <div
              key={tab.id}
              ref={manager.terminalPaneRef}
              className={`${styles.terminalPane} ${
                tab.id === activeTab?.id ? '' : styles.terminalPaneHidden
              }`.trim()}
              aria-hidden={tab.id === activeTab?.id ? undefined : true}
            >
              <TerminalPanel
                terminalId={tab.id}
                focusRef={tab.id === activeTab?.id ? manager.focus : null}
                onManage={
                  terminalScope && tab.workspaceCwd === workspaceCwd
                    ? (trigger?: HTMLElement) => manager.show(trigger)
                    : undefined
                }
                unavailable={tab.unavailable}
                onUnavailable={onTerminalUnavailable}
                onRestart={onRestartTerminal}
                bridge={
                  tab.id === activeTab?.id &&
                  tab.workspaceCwd === terminalBridge?.cwd &&
                  tab.sessionId === terminalBridge?.sessionId
                    ? terminalBridge
                    : undefined
                }
                links={
                  tab.workspaceCwd === terminalLinks?.cwd
                    ? terminalLinks
                    : undefined
                }
                onLive={onTerminalLive}
                cwd={tab.workspaceCwd ?? workspaceCwd}
                active={tab.id === activeTab?.id}
                enabled={tab.initialized !== false}
              />
            </div>
          ))}
        {localFilePath && activeWorkspaceActions?.localFileAction && (
          <LocalFileActions
            key={activeTab?.id}
            path={localFilePath}
            sizeBytes={activeTabArtifact?.sizeBytes}
            actions={activeWorkspaceActions}
          />
        )}
        {canPreviewAttachment && (
          <button
            type="button"
            className={styles.attachmentPreviewButton}
            onClick={() =>
              setPreviewAttachmentId(
                attachmentPreview ? undefined : activeTab?.id,
              )
            }
            aria-label={t(
              attachmentPreview
                ? 'attachment.showSource'
                : 'attachment.showPreview',
            )}
            aria-pressed={attachmentPreview}
          >
            {attachmentPreview ? (
              <Code2Icon aria-hidden />
            ) : (
              <EyeIcon aria-hidden />
            )}
            {t(
              attachmentPreview
                ? 'attachment.showSource'
                : 'attachment.showPreview',
            )}
          </button>
        )}
        {activeTab &&
        activeTab.kind !== 'terminal' &&
        activeTab.kind !== 'web_preview' &&
        activeTab.kind !== 'files' &&
        activeTab.kind !== 'sub_sessions' ? (
          activeTab.kind === 'pending' ? (
            <div
              className={styles.empty}
              role={activeTab.loadError ? 'alert' : 'status'}
            >
              {activeTab.loadError ?? t('common.loading')}
            </div>
          ) : activeTab.kind === 'workflow' ? (
            activeTab.sessionId ? (
              <AgentWorkflow
                tasks={agentTasks}
                loading={agentTraceLoading}
                error={agentTraceError}
                onOpenAgent={onOpenWorkflowAgent}
              />
            ) : workflow ? (
              <SessionWorkflowInspector {...workflow} />
            ) : (
              <div className={styles.empty}>{t('workflow.empty.title')}</div>
            )
          ) : activeTab.kind === 'team' ? (
            <TeamPanelTabHost
              tab={activeTab}
              workspaceCwd={workspaceCwd}
              messages={teamPanelMessages ?? []}
              onOpenMemberSession={onOpenTeamMemberSession}
              onOpenMemberSubagent={onOpenNestedSubagent}
            />
          ) : activeTab.kind === 'swarm' ? (
            <SwarmPanelTabHost
              key={activeTab.id}
              tab={activeTab}
              workspaceCwd={workspaceCwd}
              messages={teamPanelMessages ?? []}
              onOpenMemberSession={onOpenTeamMemberSession}
            />
          ) : isWorkspaceScopedTab(activeTab) &&
            (activeTab.kind !== 'scheduled_task' || activeTab.task.durable) &&
            (activeTab.kind !== 'file' || !activeTab.previewOnly) &&
            (activeTab.kind !== 'review' ||
              !showTurnChanges ||
              !(activeTab.changes ?? reviewChanges).some(
                (change) => change.diffs.length > 0,
              )) &&
            (activeTab.kind !== 'artifact' ||
              !canOpenArtifactWithoutWorkspace(
                activeTabArtifact,
                artifactsProvider,
                loading,
              )) &&
            !activeWorkspaceActions ? (
            <div className={styles.empty} role="alert">
              {t('workspace.notFoundDescription')}
            </div>
          ) : activeTab.kind === 'review' ? (
            <UnifiedChangesPanel
              key={`${activeTab.id}\0${activeTab.workspaceCwd ?? ''}\0${activeTab.sourceSessionId ? fileChangeOwnerSessionId(activeTab.sourceSessionId) : (currentSessionId ?? '')}`}
              workspaceCwd={activeTab.workspaceCwd}
              sessionId={
                activeTab.sourceSessionId
                  ? fileChangeOwnerSessionId(activeTab.sourceSessionId)
                  : currentSessionId
              }
              gitOverviewEnabled={
                items.includes('changeOverview') &&
                Boolean(activeWorkspaceActions) &&
                Boolean(activeTab.workspaceCwd)
              }
              turnChangesCount={
                showTurnChanges
                  ? (activeTab.changes ?? reviewChanges).length
                  : 0
              }
              initialScope={activeTab.initialScope}
              scopeRequestId={activeTab.scopeRequestId}
              onOpenFilePreviewPath={
                activeWorkspaceActions
                  ? (path) =>
                      onOpenFilePreview(
                        path,
                        activeTab.workspaceCwd ?? workspaceCwd,
                        activeTab.workspaceId,
                      )
                  : undefined
              }
              probeWorkspaceGitRoot={probeWorkspaceGitRoot}
              renderTurnChanges={() =>
                showTurnChanges ? (
                  <ReviewChanges
                    changes={activeTab.changes ?? reviewChanges}
                    selectedPath={activeTab.selectedPath ?? selectedReviewPath}
                    workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
                    onOpenFilePreview={
                      activeWorkspaceActions
                        ? (change) =>
                            onOpenFilePreview(
                              change,
                              activeTab.workspaceCwd ?? workspaceCwd,
                              activeTab.workspaceId,
                            )
                        : undefined
                    }
                    onDownloadFile={
                      activeWorkspaceActions
                        ? (change, isCancelled) =>
                            downloadWorkspaceFile(
                              activeWorkspaceActions,
                              change.path,
                              getReviewDownloadMimeType(change.path),
                              isCancelled,
                            )
                        : undefined
                    }
                    onDownloadError={(downloadError) => {
                      const message = t('common.downloadFailed', {
                        message: extractErrorDetail(downloadError),
                      });
                      if (onError) {
                        onError(
                          new Error(message, { cause: downloadError }),
                          message,
                        );
                      } else {
                        console.error(message, downloadError);
                      }
                    }}
                  />
                ) : null
              }
            />
          ) : activeTab.kind === 'file' ? (
            activeTab.attachmentId &&
            !activeTab.previewData &&
            activeTab.previewContent === undefined ? (
              <div
                className={styles.empty}
                role={activeTab.loadError ? 'alert' : 'status'}
              >
                {activeTab.loadError ?? t('common.loading')}
              </div>
            ) : activeTab.sourcePreview &&
              activeTab.previewData &&
              !isDocxFile(
                activeTab.workspacePath,
                activeTab.previewMimeType || activeTab.previewData.type,
              ) &&
              !isExcelFile(
                activeTab.workspacePath,
                activeTab.previewMimeType || activeTab.previewData.type,
              ) &&
              !isPdfArtifact({
                workspacePath: activeTab.workspacePath,
                mimeType:
                  activeTab.previewMimeType || activeTab.previewData.type,
              }) &&
              !normalizeTextMediaType(
                activeTab.previewMimeType || activeTab.previewData.type,
                activeTab.workspacePath,
              ) ? (
              <SourceBlobPreview
                data={activeTab.previewData}
                title={activeTab.title}
                image={
                  Boolean(getImageMimeTypeFromPath(activeTab.workspacePath)) &&
                  activeTab.previewData.type.startsWith('image/')
                }
              />
            ) : (
              <WorkspaceFilePreview
                key={activeTab.id}
                workspacePath={activeTab.workspacePath}
                workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
                location={activeTab.location}
                artifactVersion={String(activeTab.previewVersion ?? 0)}
                workspaceActions={activeWorkspaceActions!}
                previewContent={activeTab.previewContent}
                previewData={activeTab.previewData}
                previewMimeType={activeTab.previewMimeType}
                previewOnly={activeTab.previewOnly}
                showDownloadBar={
                  Boolean(activeWorkspaceActions) &&
                  !activeTab.previewOnly &&
                  !activeTab.previewData
                }
                previewKind={
                  sourceHtmlPreview ||
                  locatedPreviewKind(activeTab) ||
                  (activeTab.previewOnly &&
                    !attachmentPreview &&
                    !isDelimitedTableFile(
                      activeTab.workspacePath,
                      activeTab.previewMimeType || activeTab.previewData?.type,
                    ))
                    ? 'source'
                    : undefined
                }
              />
            )
          ) : activeTab.kind === 'source' ? (
            <SourceDetail key={activeTab.id} tab={activeTab} />
          ) : activeTab.kind === 'artifact' ? (
            <ArtifactDetailTab
              key={activeTab.id}
              artifacts={artifacts}
              artifactId={activeTab.artifactId}
              sourceSessionId={activeTab.sourceSessionId}
              workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
              workspaceActions={activeWorkspaceActions}
              previewContent={activeTab.previewContent}
              loading={loading}
              error={error}
            />
          ) : activeTab.kind === 'subagent' ? (
            deferSubagentMount ? null : (
              <SubagentDetail
                sessionId={activeTab.sessionId}
                rootToolCallId={activeTab.rootToolCallId}
                initialRootTool={activeTab.rootTool}
                workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
                onRightPanelOpen={onNestedRightPanelOpen}
                onArtifactsChange={onNestedArtifactsChange}
                onOpenSubagent={onOpenNestedSubagent}
                onError={onError}
              />
            )
          ) : activeTab.kind === 'monitor' ? (
            <MonitorTaskDetail
              key={activeTab.id}
              task={activeTab.task}
              actions={activeTab.sessionActions}
            />
          ) : activeTab.kind === 'shell' ? (
            <ShellTaskDetail
              key={activeTab.id}
              task={activeTab.task}
              actions={activeTab.sessionActions}
            />
          ) : activeTab.kind === 'session' ? (
            <SessionPanel
              key={activeTab.id}
              tabId={activeTab.id}
              sessionId={activeTab.sessionId}
              workspaceCwd={activeTab.workspaceCwd}
              title={activeTab.title}
              remote={activeTab.remote}
              onRightPanelOpen={onNestedRightPanelOpen}
              onArtifactsChange={onNestedArtifactsChange}
              onError={onError}
              onImageIngestionNotice={onImageIngestionNotice}
            />
          ) : activeTab.kind === 'side_task' ? (
            <SideTaskPanel
              key={`${activeTab.parentSessionId}:${activeTab.id}`}
              tabId={activeTab.id}
              sessionId={activeTab.sessionId}
              parentSessionId={activeTab.parentSessionId}
              workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
              title={activeTab.title}
              shouldNameFromFirstPrompt={activeTab.nameFromFirstPrompt}
              initialPrompt={activeTab.initialPrompt}
              createSession={
                onCreateSideTaskSession ?? rejectMissingSideTaskCreate
              }
              onCreated={onSideTaskCreated ?? ignoreSideTaskCreated}
              onStatus={onStatus}
              onCancelled={onCancelled}
              onTitleChange={onSideTaskTitleChange ?? ignoreSideTaskTitleChange}
              onInitialPromptRefused={onSideTaskInitialPromptRefused}
              onRightPanelOpen={onNestedRightPanelOpen}
              onArtifactsChange={onNestedArtifactsChange}
              onError={onError}
              sessionWorkflowEnabled={sessionWorkflowEnabled}
              modelManagement={modelManagement}
              unavailableModels={unavailableModels}
              mountUnavailableModelTooltip={mountUnavailableModelTooltip}
              onImageIngestionNotice={onImageIngestionNotice}
            />
          ) : activeTab.kind === 'image' ? (
            activeTab.src ? (
              <div className={styles.imagePreviewWrap}>
                <img
                  src={activeTab.src}
                  alt={activeTab.alt ?? activeTab.title}
                  className={styles.imagePreview}
                />
                <a
                  className={styles.imageDownloadButton}
                  href={activeTab.src}
                  download={imageDownloadName(activeTab.src)}
                  aria-label={t('common.download')}
                  title={t('common.download')}
                >
                  <DownloadIcon size={16} strokeWidth={1.8} />
                </a>
              </div>
            ) : (
              <div
                className={styles.empty}
                role={activeTab.loadError ? 'alert' : 'status'}
              >
                {activeTab.loadError ?? t('common.loading')}
              </div>
            )
          ) : activeTab.kind === 'context_usage' ||
            activeTab.kind === 'token_usage' ||
            activeTab.kind === 'trajectory' ? (
            <SessionAnalyticsTabPanel
              tab={activeTab}
              controls={
                activeTab.kind === 'context_usage'
                  ? contextUsageControls?.[activeTab.sessionId]
                  : undefined
              }
              onOpenMemoryFile={onOpenMemoryFile}
              navigation={trajectoryNavigation}
              currentModel={
                activeTab.sessionId && activeTab.sessionId === currentSessionId
                  ? currentModel
                  : undefined
              }
            />
          ) : activeTab.kind === 'artifacts' ? (
            <ArtifactsListPanel
              key={artifactsTabScopeKey}
              sessionId={activeTab.sessionId}
              currentTurnId={
                activeTab.sessionId === currentSessionId
                  ? artifactTurnId
                  : undefined
              }
              artifacts={
                currentSessionId && activeTab.sessionId !== currentSessionId
                  ? []
                  : (sessionArtifacts ?? artifacts)
              }
              loading={loading}
              {...artifactListFilterProps}
              onOpenArtifact={onOpenArtifact}
            />
          ) : activeTab.kind === 'pr' ? (
            <PrPanelTabHost key={activeTab.id} tab={activeTab} />
          ) : activeTab.kind === 'turn_calls' ? (
            <TurnCallsPanel
              key={`${activeTab.sessionId}:${workspaceCwd}`}
              turnId={activeTab.turnId}
              ownerSessionId={activeTab.sessionId}
              recordId={activeTab.recordId}
              promptId={activeTab.promptId}
              promptLabel={activeTab.promptLabel}
              onSelectPrompt={onSelectTurnCallsPrompt}
              workspaceCwd={workspaceCwd}
              onOpenFile={onNestedRightPanelOpen}
              onOpenAgent={onOpenNestedSubagent}
            />
          ) : (
            <ScheduledTaskDetail
              key={activeTab.id}
              task={activeTab.task}
              actions={activeWorkspaceActions}
              liveSessionTask={
                liveSnapshotBelongsToActiveTask
                  ? liveSessionScheduledTasks?.get(
                      scheduledTaskRuntimeKey({
                        scope: 'session',
                        source:
                          activeTab.task.cron === '@wakeup' ? 'wakeup' : 'cron',
                        id: activeTab.task.id,
                      }),
                    )
                  : undefined
              }
              hasLiveSessionSnapshot={
                hasLiveSessionScheduledSnapshot &&
                liveSnapshotBelongsToActiveTask
              }
              hasLiveDurableScheduledSnapshot={
                hasLiveDurableScheduledSnapshot &&
                liveSnapshotBelongsToActiveTask &&
                (liveDurableScheduledTasksWorkspaceId === undefined ||
                  (activeTab.task.workspaceId ?? null) ===
                    liveDurableScheduledTasksWorkspaceId)
              }
              liveDurableTask={
                activeTab.task.durable && liveSnapshotBelongsToActiveTask
                  ? liveDurableScheduledTasks?.find(
                      (entry) =>
                        entry.id === activeTab.task.id &&
                        entry.workspaceId === activeTab.task.workspaceId &&
                        entry.task.sessionId === activeTab.sourceSessionId,
                    )?.task
                  : undefined
              }
              confirmedDurableDeletion={
                activeTab.task.durable &&
                liveSnapshotBelongsToActiveTask &&
                confirmedDeletedDurableTaskKeys?.has(
                  JSON.stringify([
                    activeTab.task.workspaceId ?? null,
                    activeTab.task.id,
                  ]),
                )
              }
              confirmedSessionCancellation={
                !activeTab.task.durable &&
                liveSnapshotBelongsToActiveTask &&
                Boolean(
                  confirmedCancelledSessionTaskIds?.has(
                    scheduledTaskRuntimeKey({
                      scope: 'session',
                      source:
                        activeTab.task.cron === '@wakeup' ? 'wakeup' : 'cron',
                      id: activeTab.task.id,
                    }),
                  ),
                )
              }
              sourceSessionId={activeTab.sourceSessionId}
              onCancelSessionTask={onCancelSessionScheduledTask}
              onSessionTaskStopped={onSessionScheduledTaskStopped}
              onDurableTaskDeleted={onDurableScheduledTaskDeleted}
              onMutated={onScheduledTasksMutated}
            />
          )
        ) : null}
      </PreviewInsertScope>
    </RightPanelShell>
  );
  return (
    <TableComposerProvider value={panelComposer}>
      {panel}
      {rename.dialog}
      <TerminalManagerHost
        manager={manager}
        scope={terminalScope}
        tabs={tabs}
        onSelect={onSelectTab}
        onClose={(id) => onCloseTab(id, true)}
      />
    </TableComposerProvider>
  );
}

function TabSubagentIcon() {
  return (
    <svg
      className={styles.tabIconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <circle cx="12" cy="8" r="3" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M6.5 19c.7-3.1 2.5-4.7 5.5-4.7s4.8 1.6 5.5 4.7"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TabReviewIcon() {
  return (
    <svg
      className={styles.tabIconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
    >
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M9 9.5h6M12 6.5v6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path
        d="M9 16h6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TabScheduledTaskIcon() {
  return (
    <svg
      className={styles.tabIconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
    >
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path
        d="M12 8v4l3 2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ArtifactDetailTab({
  artifacts,
  artifactId,
  sourceSessionId,
  workspaceCwd,
  workspaceActions,
  previewContent,
  loading,
  error,
}: {
  artifacts: readonly DaemonSessionArtifact[];
  artifactId: string;
  sourceSessionId?: string;
  workspaceCwd?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  loading?: boolean;
  error?: string | null;
}) {
  const { t } = useI18n();
  const artifact = artifacts.find((item) => item.id === artifactId);
  if (artifact) {
    return (
      <ArtifactDetail
        artifact={artifact}
        sourceSessionId={sourceSessionId}
        workspaceCwd={workspaceCwd}
        workspaceActions={workspaceActions}
        previewContent={previewContent}
      />
    );
  }
  if (loading) {
    return <div className={styles.empty}>{t('artifact.loading')}</div>;
  }
  if (error) {
    return <div className={styles.empty}>{error}</div>;
  }
  return <div className={styles.empty}>{t('artifact.notFound')}</div>;
}

function matchesScheduledTaskScope(
  candidate: DaemonScheduledTask,
  id: string,
  workspaceId: string | undefined,
  sourceSessionId: string | undefined,
  unboundCreation = false,
): boolean {
  if (
    candidate.id !== id ||
    (candidate.workspaceId !== undefined &&
      candidate.workspaceId !== workspaceId)
  ) {
    return false;
  }
  if (unboundCreation) return true;
  return candidate.sessionId == null || candidate.sessionId === sourceSessionId;
}

function findScopedDurableTask(
  tasks: readonly DaemonScheduledTask[],
  id: string,
  workspaceId: string | undefined,
  sourceSessionId: string | undefined,
  unboundCreation: boolean,
): DaemonScheduledTask | null {
  if (unboundCreation) {
    const matches = tasks.filter((item) =>
      matchesScheduledTaskScope(item, id, workspaceId, sourceSessionId, true),
    );
    if (matches.length === 1) return matches[0]!;
    return matches.find((item) => item.sessionId == null) ?? null;
  }
  return (
    tasks.find(
      (item) =>
        item.id === id &&
        item.sessionId === sourceSessionId &&
        (item.workspaceId === undefined || item.workspaceId === workspaceId),
    ) ??
    tasks.find((item) =>
      matchesScheduledTaskScope(item, id, workspaceId, sourceSessionId, false),
    ) ??
    null
  );
}

function isTaskNotFoundError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const candidate = err as { status?: unknown; code?: unknown };
    if (candidate.status === 404 || candidate.code === 'task_not_found') {
      return true;
    }
  }
  return (
    err instanceof Error &&
    (err.message.includes('task_not_found') ||
      err.message.includes('Task not found'))
  );
}

function ScheduledTaskDetail({
  task,
  sourceSessionId,
  actions,
  liveSessionTask,
  hasLiveSessionSnapshot = false,
  hasLiveDurableScheduledSnapshot = false,
  liveDurableTask,
  confirmedDurableDeletion = false,
  confirmedSessionCancellation = false,
  onCancelSessionTask,
  onSessionTaskStopped,
  onDurableTaskDeleted,
  onMutated,
}: {
  task: TurnOutputScheduledTask;
  sourceSessionId?: string;
  actions: ArtifactWorkspaceActions | undefined;
  liveSessionTask?: DaemonSessionScheduledTaskStatus;
  hasLiveSessionSnapshot?: boolean;
  hasLiveDurableScheduledSnapshot?: boolean;
  liveDurableTask?: DaemonScheduledTask;
  confirmedDurableDeletion?: boolean;
  confirmedSessionCancellation?: boolean;
  onCancelSessionTask?: (
    taskId: string,
    source?: 'cron' | 'wakeup',
  ) => Promise<boolean>;
  onSessionTaskStopped?: (
    taskId: string,
    sourceSessionId?: string,
    source?: 'cron' | 'wakeup',
  ) => void;
  onDurableTaskDeleted?: (
    id: string,
    workspaceId: string | undefined,
    sourceSessionId: string | undefined,
  ) => void;
  onMutated?: () => void;
}) {
  const { t } = useI18n();
  const [loadedTask, setLoadedTask] = useState<DaemonScheduledTask | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState(task.prompt);
  const [builder, setBuilder] = useState<BuilderState>(() =>
    parseCronToBuilder(task.cron),
  );
  const [showForm, setShowForm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [stopConfirmed, setStopConfirmed] = useState(false);
  const [durableDeletionConfirmed, setDurableDeletionConfirmed] =
    useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const showFormRef = useRef(showForm);
  showFormRef.current = showForm;
  const liveDurableSnapshotRef = useRef({
    hasLiveDurableScheduledSnapshot,
    liveDurableTask,
  });
  liveDurableSnapshotRef.current = {
    hasLiveDurableScheduledSnapshot,
    liveDurableTask,
  };
  const requestRef = useRef(0);
  const loadRequestRef = useRef(0);
  const pendingLoadRequestsRef = useRef(new Set<number>());
  const requestScopeRef = useRef({
    actions,
    taskId: task.id,
    workspaceId: task.workspaceId,
    sourceSessionId,
  });
  requestScopeRef.current = {
    actions,
    taskId: task.id,
    workspaceId: task.workspaceId,
    sourceSessionId,
  };
  const isCurrentRequest = useCallback(
    (
      request: number,
      requestActions: ArtifactWorkspaceActions,
      taskId: string,
      workspaceId: string | undefined,
      sourceSessionId: string | undefined,
    ) => {
      const scope = requestScopeRef.current;
      return (
        request === requestRef.current &&
        scope.actions === requestActions &&
        scope.taskId === taskId &&
        scope.workspaceId === workspaceId &&
        scope.sourceSessionId === sourceSessionId
      );
    },
    [],
  );
  const isCurrentLoad = useCallback(
    (
      request: number,
      requestActions: ArtifactWorkspaceActions,
      taskId: string,
      workspaceId: string | undefined,
      sourceSessionId: string | undefined,
    ) => {
      const scope = requestScopeRef.current;
      return (
        request === loadRequestRef.current &&
        scope.actions === requestActions &&
        scope.taskId === taskId &&
        scope.workspaceId === workspaceId &&
        scope.sourceSessionId === sourceSessionId
      );
    },
    [],
  );
  useEffect(
    () => () => {
      requestRef.current += 1;
      loadRequestRef.current += 1;
    },
    [],
  );
  useEffect(() => {
    pendingLoadRequestsRef.current.clear();
    setLoading(false);
    setBusy(false);
    setSubmitting(false);
    setFormError(null);
  }, [actions, task.id, task.workspaceId, sourceSessionId]);
  useEffect(() => {
    setStopConfirmed(false);
    setDurableDeletionConfirmed(false);
  }, [task.id, task.workspaceId, sourceSessionId]);

  const hasKnownTaskId = task.id !== task.toolCallId;
  const isUnboundCreation = task.durable && task.unboundCreation === true;
  const loadTask = useCallback(async () => {
    const loadRequest = ++loadRequestRef.current;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    if (!task.durable || !actions || !hasKnownTaskId || !sourceSessionId) {
      setLoadedTask(null);
      setName('');
      setPrompt(task.prompt);
      setBuilder(parseCronToBuilder(task.cron));
      setLoadError(null);
      setLoading(false);
      return;
    }
    pendingLoadRequestsRef.current.add(loadRequest);
    setLoading(true);
    setLoadError(null);
    try {
      const tasks = await actions.listScheduledTasks(workspaceId);
      if (
        !isCurrentLoad(
          loadRequest,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      const candidate = findScopedDurableTask(
        tasks,
        task.id,
        workspaceId,
        sourceSessionId,
        isUnboundCreation,
      );
      const snapshot = liveDurableSnapshotRef.current;
      const match =
        !isUnboundCreation &&
        candidate &&
        candidate.sessionId === sourceSessionId &&
        sourceSessionId !== undefined &&
        snapshot.hasLiveDurableScheduledSnapshot &&
        !snapshot.liveDurableTask
          ? null
          : candidate;
      setLoadedTask(match);
      if (showFormRef.current) return;
      if (match) {
        setName(match.name ?? '');
        setPrompt(match.prompt);
        setBuilder(parseCronToBuilder(match.cron));
      } else {
        setName('');
        setPrompt(task.prompt);
        setBuilder(parseCronToBuilder(task.cron));
      }
    } catch (err) {
      if (
        isCurrentLoad(
          loadRequest,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      ) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      pendingLoadRequestsRef.current.delete(loadRequest);
      setLoading(pendingLoadRequestsRef.current.size > 0);
    }
  }, [
    actions,
    hasKnownTaskId,
    isCurrentLoad,
    isUnboundCreation,
    task.cron,
    task.durable,
    task.id,
    task.prompt,
    task.workspaceId,
    sourceSessionId,
  ]);

  useEffect(() => {
    void loadTask();
  }, [loadTask]);

  useEffect(() => {
    if (confirmedDurableDeletion) {
      loadRequestRef.current += 1;
      setLoadedTask(null);
      setLoading(false);
      setLoadError(null);
      setShowForm(false);
      setShowDeleteConfirm(false);
      return;
    }
    if (liveDurableTask) {
      loadRequestRef.current += 1;
      setLoadedTask(liveDurableTask);
      setLoading(false);
      setLoadError(null);
      // External updates must not replace a draft the user is still editing.
      if (showFormRef.current) return;
      setName(liveDurableTask.name ?? '');
      setPrompt(liveDurableTask.prompt);
      setBuilder(parseCronToBuilder(liveDurableTask.cron));
      return;
    }
    if (hasLiveDurableScheduledSnapshot && sourceSessionId) {
      // The session-filtered snapshot only lists tasks bound to
      // sourceSessionId; an unbound-created task (whether still null or adopted
      // into its own dedicated task session by keepalive) is legitimately
      // absent from it and keeps its workspace-list hydration.
      setLoadedTask((previous) =>
        previous && (isUnboundCreation || previous.sessionId == null)
          ? previous
          : null,
      );
    }
  }, [
    confirmedDurableDeletion,
    hasLiveDurableScheduledSnapshot,
    isUnboundCreation,
    liveDurableTask,
    sourceSessionId,
  ]);

  useEffect(() => {
    if (stopConfirmed) detailRef.current?.focus();
  }, [stopConfirmed]);

  const isSessionScoped = !task.durable;
  const sessionCancellationConfirmed =
    isSessionScoped && (stopConfirmed || confirmedSessionCancellation);
  const hasSessionScopedLiveTask = isSessionScoped && Boolean(liveSessionTask);
  const isSessionScopedPaused =
    hasSessionScopedLiveTask &&
    !sessionCancellationConfirmed &&
    liveSessionTask?.enabled === false;
  const isSessionScopedCancelled =
    isSessionScoped && hasLiveSessionSnapshot && sessionCancellationConfirmed;
  const isDeleted =
    task.durable &&
    hasKnownTaskId &&
    (confirmedDurableDeletion || durableDeletionConfirmed);
  const hasUnavailableDurableLiveState =
    task.durable && !isDeleted && !loading && !loadError && !loadedTask;
  const canEdit =
    Boolean(loadedTask && actions && sourceSessionId) && !isDeleted;
  const canCancelSession =
    hasSessionScopedLiveTask &&
    !sessionCancellationConfirmed &&
    Boolean(onCancelSessionTask);
  const detailTitle = loadedTask?.name || loadedTask?.prompt || task.title;
  const detailPrompt =
    loadedTask?.prompt ?? liveSessionTask?.prompt ?? task.prompt;
  const detailCron = loadedTask?.cron ?? liveSessionTask?.cronExpr ?? task.cron;
  const detailRecurring =
    loadedTask?.recurring ?? liveSessionTask?.recurring ?? task.recurring;
  const detailEnabled = loadedTask?.enabled;

  const openEdit = useCallback(() => {
    if (!loadedTask) return;
    setName(loadedTask.name ?? '');
    setPrompt(loadedTask.prompt);
    setBuilder(parseCronToBuilder(loadedTask.cron));
    setFormError(null);
    setShowForm(true);
  }, [loadedTask]);

  const closeEdit = useCallback(() => {
    setShowForm(false);
    setFormError(null);
    if (!loadedTask) return;
    setName(loadedTask.name ?? '');
    setPrompt(loadedTask.prompt);
    setBuilder(parseCronToBuilder(loadedTask.cron));
  }, [loadedTask]);

  const runWithCurrentTaskOwner = useCallback(
    async <T,>(
      request: number,
      currentTask: DaemonScheduledTask,
      mutate: (expectedOwner: string | null) => Promise<T>,
    ): Promise<T> => {
      const workspaceId = task.workspaceId;
      let expectedOwner: string | null = currentTask.sessionId ?? null;
      if (isUnboundCreation && expectedOwner === null) {
        const refreshed = findScopedDurableTask(
          await actions!.listScheduledTasks(workspaceId),
          task.id,
          workspaceId,
          sourceSessionId,
          true,
        );
        if (
          !isCurrentRequest(
            request,
            actions!,
            task.id,
            workspaceId,
            sourceSessionId,
          )
        ) {
          throw new DOMException('Request superseded', 'AbortError');
        }
        if (refreshed?.sessionId) {
          expectedOwner = refreshed.sessionId;
        }
      }
      try {
        return await mutate(expectedOwner);
      } catch (err) {
        if (
          !isUnboundCreation ||
          expectedOwner !== null ||
          !isTaskNotFoundError(err) ||
          !isCurrentRequest(
            request,
            actions!,
            task.id,
            workspaceId,
            sourceSessionId,
          )
        ) {
          throw err;
        }
        const refreshed = findScopedDurableTask(
          await actions!.listScheduledTasks(workspaceId),
          task.id,
          workspaceId,
          sourceSessionId,
          true,
        );
        if (
          !isCurrentRequest(
            request,
            actions!,
            task.id,
            workspaceId,
            sourceSessionId,
          ) ||
          !refreshed?.sessionId
        ) {
          throw err;
        }
        return mutate(refreshed.sessionId);
      }
    },
    [
      actions,
      isCurrentRequest,
      isUnboundCreation,
      sourceSessionId,
      task.id,
      task.workspaceId,
    ],
  );

  const handleSave = useCallback(async () => {
    if (!loadedTask || !actions || !sourceSessionId) return;
    const cron = buildCron(builder);
    if (!cron) {
      setFormError(t('scheduledTasks.error.invalidSchedule'));
      return;
    }
    if (prompt.trim().length === 0) {
      setFormError(t('scheduledTasks.error.emptyPrompt'));
      return;
    }
    const request = ++requestRef.current;
    loadRequestRef.current += 1;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    setSubmitting(true);
    setFormError(null);
    try {
      const updated = await runWithCurrentTaskOwner(
        request,
        loadedTask,
        (expectedOwner) =>
          actions.updateScheduledTask(
            loadedTask.id,
            {
              cron,
              prompt: prompt.trim(),
              name: name.trim() || null,
            },
            workspaceId,
            expectedOwner,
          ),
      );
      if (
        !isCurrentRequest(
          request,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      if (
        !matchesScheduledTaskScope(
          updated,
          taskId,
          workspaceId,
          sourceSessionId,
          isUnboundCreation,
        )
      ) {
        throw new Error(t('scheduledTasks.error.workspaceUnavailable'));
      }
      setLoadedTask(updated);
      setName(updated.name ?? '');
      setPrompt(updated.prompt);
      setBuilder(parseCronToBuilder(updated.cron));
      setShowForm(false);
      onMutated?.();
    } catch (err) {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setSubmitting(false);
      }
    }
  }, [
    actions,
    builder,
    isCurrentRequest,
    isUnboundCreation,
    loadedTask,
    name,
    onMutated,
    prompt,
    runWithCurrentTaskOwner,
    sourceSessionId,
    t,
    task.id,
    task.workspaceId,
  ]);

  const handleToggle = useCallback(async () => {
    if (!loadedTask || !actions || !sourceSessionId) return;
    const request = ++requestRef.current;
    loadRequestRef.current += 1;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    setBusy(true);
    setFormError(null);
    try {
      const updated = await runWithCurrentTaskOwner(
        request,
        loadedTask,
        (expectedOwner) =>
          actions.updateScheduledTask(
            loadedTask.id,
            {
              enabled: !loadedTask.enabled,
            },
            workspaceId,
            expectedOwner,
          ),
      );
      if (
        !isCurrentRequest(
          request,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      if (
        !matchesScheduledTaskScope(
          updated,
          taskId,
          workspaceId,
          sourceSessionId,
          isUnboundCreation,
        )
      ) {
        throw new Error(t('scheduledTasks.error.workspaceUnavailable'));
      }
      setLoadedTask(updated);
      onMutated?.();
    } catch (err) {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setBusy(false);
      }
    }
  }, [
    actions,
    isCurrentRequest,
    isUnboundCreation,
    loadedTask,
    onMutated,
    runWithCurrentTaskOwner,
    sourceSessionId,
    t,
    task.id,
    task.workspaceId,
  ]);

  const handleDelete = useCallback(async () => {
    if (!loadedTask || !actions || !sourceSessionId) return;
    const request = ++requestRef.current;
    loadRequestRef.current += 1;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    setBusy(true);
    setFormError(null);
    try {
      let deletedOwner: string | null = loadedTask.sessionId ?? null;
      await runWithCurrentTaskOwner(request, loadedTask, (expectedOwner) => {
        deletedOwner = expectedOwner;
        return actions.deleteScheduledTask(
          loadedTask.id,
          workspaceId,
          expectedOwner,
        );
      });
      if (
        !isCurrentRequest(
          request,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      setLoadedTask(null);
      setDurableDeletionConfirmed(true);
      setShowDeleteConfirm(false);
      onDurableTaskDeleted?.(
        loadedTask.id,
        task.workspaceId,
        deletedOwner ?? undefined,
      );
      onMutated?.();
    } catch (err) {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setBusy(false);
      }
    }
  }, [
    actions,
    isCurrentRequest,
    loadedTask,
    onDurableTaskDeleted,
    onMutated,
    runWithCurrentTaskOwner,
    sourceSessionId,
    task.id,
    task.workspaceId,
  ]);

  const handleCancelSessionTask = useCallback(async () => {
    if (!onCancelSessionTask || !liveSessionTask) return;
    setBusy(true);
    setFormError(null);
    try {
      const cancelled = await onCancelSessionTask(
        liveSessionTask.id,
        liveSessionTask.source,
      );
      if (!cancelled) {
        setFormError(t('scheduledTasks.error.cancelFailed'));
        return;
      }
      onSessionTaskStopped?.(
        liveSessionTask.id,
        sourceSessionId,
        liveSessionTask.source,
      );
      setStopConfirmed(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [
    liveSessionTask,
    onCancelSessionTask,
    onSessionTaskStopped,
    sourceSessionId,
    t,
  ]);

  const previewCron = buildCron(builder);
  const previewLabel = previewCron ? describeCron(previewCron, t) : null;

  return (
    <div
      ref={detailRef}
      className={styles.detail}
      role="group"
      aria-label={t('environment.scheduledTasks')}
      tabIndex={-1}
    >
      {loading && (
        <div className={styles.empty}>{t('scheduledTasks.loading')}</div>
      )}
      {loadError && <div className={taskStyles.loadError}>{loadError}</div>}
      {isDeleted && (
        <div className={styles.empty}>
          {t('scheduledTasks.deletedSnapshot')}
        </div>
      )}
      {hasUnavailableDurableLiveState && (
        <div className={styles.empty}>
          {t('scheduledTasks.durableHistoricalSnapshot')}
        </div>
      )}
      {isSessionScoped && (
        <div className={styles.empty}>
          {isSessionScopedCancelled
            ? t('scheduledTasks.sessionScopedCancelled')
            : hasSessionScopedLiveTask
              ? isSessionScopedPaused
                ? t('scheduledTasks.sessionScopedPaused')
                : t('scheduledTasks.sessionScopedActive')
              : t('scheduledTasks.sessionScopedSnapshot')}
        </div>
      )}
      <div className={styles.section}>
        <div className={styles.fieldGrid}>
          <span className={styles.fieldLabel}>{t('scheduledTasks.name')}</span>
          <span className={styles.fieldValue}>{detailTitle}</span>
          <span className={styles.fieldLabel}>
            {t('scheduledTasks.taskId')}
          </span>
          <span className={styles.fieldValue}>{task.id}</span>
          <span className={styles.fieldLabel}>
            {t('scheduledTasks.schedule')}
          </span>
          <span className={styles.fieldValue}>
            {detailCron === '@wakeup'
              ? t('environment.scheduledTasks.scopeWakeup')
              : describeCron(detailCron, t)}
          </span>
          <span className={styles.fieldLabel}>Cron</span>
          <span className={styles.fieldValue}>{detailCron}</span>
          <span className={styles.fieldLabel}>{t('scheduledTasks.type')}</span>
          <span className={styles.fieldValue}>
            {detailRecurring
              ? t('scheduledTasks.repeats')
              : t('scheduledTasks.runsOnce')}
          </span>
          {detailEnabled !== undefined && (
            <>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.status')}
              </span>
              <span className={styles.fieldValue}>
                {detailEnabled
                  ? t('scheduledTasks.enable')
                  : t('scheduledTasks.disable')}
              </span>
            </>
          )}
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>{t('scheduledTasks.prompt')}</div>
        <div className={styles.description}>{detailPrompt}</div>
      </div>

      {formError && <div className={taskStyles.formError}>{formError}</div>}

      <div className={styles.actionsRow}>
        {isSessionScoped && canCancelSession ? (
          <button
            type="button"
            className={taskStyles.secondaryButton}
            disabled={busy}
            onClick={() => void handleCancelSessionTask()}
          >
            {t('scheduledTasks.stopSessionTask')}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={taskStyles.primaryButton}
              disabled={!canEdit || busy}
              onClick={openEdit}
            >
              {t('scheduledTasks.edit')}
            </button>
            <button
              type="button"
              className={taskStyles.secondaryButton}
              disabled={!canEdit || busy}
              onClick={() => void handleToggle()}
            >
              {loadedTask?.enabled
                ? t('scheduledTasks.disable')
                : t('scheduledTasks.enable')}
            </button>
            <button
              type="button"
              className={taskStyles.secondaryButton}
              disabled={!canEdit || busy}
              onClick={() => setShowDeleteConfirm(true)}
            >
              {t('scheduledTasks.delete')}
            </button>
          </>
        )}
      </div>

      {showDeleteConfirm && loadedTask && (
        <DialogShell
          title={t('scheduledTasks.deleteConfirmTitle')}
          size="sm"
          onClose={() => setShowDeleteConfirm(false)}
        >
          <div className={taskStyles.formFields}>
            <div className={styles.description}>
              {t('scheduledTasks.deleteConfirm', {
                name: loadedTask.name || loadedTask.prompt,
              })}
            </div>
            {formError && (
              <div className={taskStyles.formError}>{formError}</div>
            )}
            <div className={taskStyles.formActions}>
              <button
                type="button"
                className={taskStyles.secondaryButton}
                onClick={() => setShowDeleteConfirm(false)}
                disabled={busy}
              >
                {t('scheduledTasks.cancel')}
              </button>
              <button
                type="button"
                className={taskStyles.primaryButton}
                onClick={() => void handleDelete()}
                disabled={busy}
              >
                {t('scheduledTasks.delete')}
              </button>
            </div>
          </div>
        </DialogShell>
      )}

      {showForm && (
        <DialogShell
          title={t('scheduledTasks.editTitle')}
          size="md"
          onClose={closeEdit}
        >
          <div className={taskStyles.formFields}>
            <label className={taskStyles.field}>
              <span className={taskStyles.fieldLabel}>
                {t('scheduledTasks.name')}
              </span>
              <input
                className={taskStyles.input}
                type="text"
                value={name}
                maxLength={200}
                placeholder={t('scheduledTasks.namePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            <label className={taskStyles.field}>
              <span className={taskStyles.fieldLabel}>
                {t('scheduledTasks.prompt')}
                <span className={taskStyles.required}>*</span>
              </span>
              <textarea
                className={taskStyles.textarea}
                value={prompt}
                rows={4}
                maxLength={100_000}
                placeholder={t('scheduledTasks.promptPlaceholder')}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </label>

            <div className={taskStyles.scheduleRow}>
              <label className={taskStyles.field}>
                <span className={taskStyles.fieldLabel}>
                  {t('scheduledTasks.frequency')}
                </span>
                <select
                  className={taskStyles.select}
                  value={builder.frequency}
                  onChange={(e) => {
                    const frequency = e.target.value as Frequency;
                    setBuilder((value) => ({
                      ...value,
                      frequency,
                      ...(frequency === 'hourly' ? { time: '00:00' } : {}),
                    }));
                  }}
                >
                  {FREQUENCIES.map((frequency) => (
                    <option key={frequency} value={frequency}>
                      {t(`scheduledTasks.freq.${frequency}`)}
                    </option>
                  ))}
                </select>
              </label>

              {(builder.frequency === 'daily' ||
                builder.frequency === 'weekdays' ||
                builder.frequency === 'weekly') && (
                <label className={taskStyles.field}>
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.time')}
                  </span>
                  <input
                    className={taskStyles.input}
                    type="time"
                    value={builder.time}
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        time: e.target.value,
                      }))
                    }
                  />
                </label>
              )}

              {builder.frequency === 'weekly' && (
                <label className={taskStyles.field}>
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.weekday')}
                  </span>
                  <select
                    className={taskStyles.select}
                    value={builder.weekday}
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        weekday: Number(e.target.value),
                      }))
                    }
                  >
                    {t('scheduledTasks.weekdayNames')
                      .split(',')
                      .map((label, index) => (
                        <option key={index} value={index}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'minutes' && (
                <label className={taskStyles.field}>
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.interval')}
                  </span>
                  <select
                    className={taskStyles.select}
                    value={builder.minuteInterval}
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        minuteInterval: Number(e.target.value),
                      }))
                    }
                  >
                    {MINUTE_INTERVALS.map((minute) => (
                      <option key={minute} value={minute}>
                        {minute}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'custom' && (
                <label
                  className={`${taskStyles.field} ${taskStyles.fieldGrow}`}
                >
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.cron')}
                  </span>
                  <input
                    className={taskStyles.input}
                    type="text"
                    value={builder.customCron}
                    spellCheck={false}
                    placeholder="0 9 * * 1-5"
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        customCron: e.target.value,
                      }))
                    }
                  />
                </label>
              )}
            </div>

            <div className={taskStyles.preview}>
              {previewLabel ? (
                <>
                  <span className={taskStyles.previewLabel}>
                    {previewLabel}
                  </span>
                  <code className={taskStyles.previewCron}>{previewCron}</code>
                </>
              ) : (
                <span className={taskStyles.previewInvalid}>
                  {t('scheduledTasks.error.invalidSchedule')}
                </span>
              )}
            </div>

            {formError && (
              <div className={taskStyles.formError}>{formError}</div>
            )}

            <div className={taskStyles.formActions}>
              <button
                type="button"
                className={taskStyles.secondaryButton}
                onClick={closeEdit}
                disabled={submitting}
              >
                {t('scheduledTasks.cancel')}
              </button>
              <button
                type="button"
                className={taskStyles.primaryButton}
                onClick={() => void handleSave()}
                disabled={
                  submitting ||
                  hasUnavailableDurableLiveState ||
                  isDeleted ||
                  !sourceSessionId
                }
              >
                {submitting
                  ? t('scheduledTasks.saving')
                  : t('scheduledTasks.save')}
              </button>
            </div>
          </div>
        </DialogShell>
      )}
    </div>
  );
}

function ReviewChanges({
  changes,
  selectedPath,
  workspaceCwd,
  onOpenFilePreview,
  onDownloadFile,
  onDownloadError,
}: {
  changes: readonly TurnOutputFileChange[];
  selectedPath: string | null;
  workspaceCwd?: string;
  onOpenFilePreview?: (change: TurnOutputFileChange) => void;
  onDownloadFile?: (
    change: TurnOutputFileChange,
    isCancelled: () => boolean,
  ) => Promise<void>;
  onDownloadError: (error: unknown) => void;
}) {
  const { t, isRtl } = useI18n();
  const [isTreeOpen, setIsTreeOpen] = useState(false);
  const [isFileListOpen, setIsFileListOpen] = useState(true);
  const [isReviewStacked, setIsReviewStacked] = useState(false);
  const [reviewListWidth, setReviewListWidth] = useState(520);
  const reviewListWidthRef = useRef(reviewListWidth);
  const reviewContentRef = useRef<HTMLDivElement | null>(null);
  const reviewResizeCleanupRef = useRef<(() => void) | null>(null);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [downloadingPaths, setDownloadingPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    // StrictMode replays setup -> cleanup -> setup without re-running useRef's
    // initializer, so restore the flag or every download looks cancelled.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const showTree = isTreeOpen;
  const fileTree = useMemo(
    () => buildFileTree(changes, workspaceCwd),
    [changes, workspaceCwd],
  );

  useEffect(() => {
    setExpandedPath(selectedPath);
  }, [selectedPath]);

  useEffect(() => {
    reviewListWidthRef.current = reviewListWidth;
  }, [reviewListWidth]);

  useEffect(() => {
    const container = reviewContentRef.current;
    if (!container) return;
    const update = () => {
      setIsReviewStacked(container.clientWidth < MAX_REVIEW_SIDE_BY_SIDE_WIDTH);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [isFileListOpen]);

  useEffect(() => () => reviewResizeCleanupRef.current?.(), []);

  const handleReviewSplitResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const container = reviewContentRef.current;
      if (!container) return;
      event.preventDefault();
      const resizeHandle = event.currentTarget;
      resizeHandle.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startWidth = reviewListWidthRef.current;
      const containerWidth = container.getBoundingClientRect().width;
      const maxWidth = Math.max(180, containerWidth - 180);
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      let pendingWidth = startWidth;
      let animationFrame: number | null = null;

      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const flushWidth = () => {
        animationFrame = null;
        setReviewListWidth(pendingWidth);
      };

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const deltaX = isRtl
          ? startX - moveEvent.clientX
          : moveEvent.clientX - startX;
        pendingWidth = Math.min(maxWidth, Math.max(180, startWidth + deltaX));
        if (animationFrame === null) {
          animationFrame = window.requestAnimationFrame(flushWidth);
        }
      };
      let handlePointerUp: () => void = () => {};
      const cleanupResize = (commitWidth: boolean) => {
        reviewResizeCleanupRef.current = null;
        if (animationFrame !== null) {
          window.cancelAnimationFrame(animationFrame);
          animationFrame = null;
        }
        if (commitWidth) setReviewListWidth(pendingWidth);
        if (resizeHandle.hasPointerCapture(event.pointerId)) {
          resizeHandle.releasePointerCapture(event.pointerId);
        }
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerUp);
      };
      handlePointerUp = () => cleanupResize(true);
      reviewResizeCleanupRef.current = () => cleanupResize(false);
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      window.addEventListener('pointercancel', handlePointerUp);
    },
    [isRtl],
  );
  if (changes.length === 0) {
    return <div className={styles.empty}>{t('artifact.noFileChanges')}</div>;
  }

  const totals = sumLineStats(changes);
  const toggleDiff = (path: string) => {
    setExpandedPath((current) => (current === path ? null : path));
  };
  const downloadFile = async (change: TurnOutputFileChange) => {
    if (!onDownloadFile || downloadingPaths.has(change.path)) return;
    setDownloadingPaths((current) => new Set(current).add(change.path));
    try {
      await onDownloadFile(change, () => !mountedRef.current);
    } catch (error) {
      if (mountedRef.current) onDownloadError(error);
    } finally {
      setDownloadingPaths((current) => {
        const next = new Set(current);
        next.delete(change.path);
        return next;
      });
    }
  };

  return (
    <div className={styles.review}>
      <div className={styles.reviewToolbar}>
        <div className={styles.reviewToolbarTitle}>
          <span>{t('turnOutputs.previousTurn')}</span>
          <LineStats
            additions={totals?.additions}
            deletions={totals?.deletions}
            className={styles.lineStats}
            additionsClassName={styles.additions}
            deletionsClassName={styles.deletions}
          />
        </div>
        <div className={styles.reviewToolbarActions}>
          <button
            type="button"
            className={styles.reviewTotalsButton}
            onClick={() => setIsFileListOpen((value) => !value)}
            aria-expanded={isFileListOpen}
          >
            <span>{t('turnOutputs.fileCount', { count: changes.length })}</span>
            <span
              className={[
                styles.chevron,
                isFileListOpen ? styles.chevronOpen : '',
              ]
                .filter(Boolean)
                .join(' ')}
              aria-hidden="true"
            >
              <ChevronIcon />
            </span>
          </button>
          <button
            type="button"
            className={[
              styles.iconButton,
              isTreeOpen ? styles.iconButtonActive : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={() => setIsTreeOpen((value) => !value)}
            aria-label={
              isTreeOpen
                ? t('turnOutputs.closeFileTree')
                : t('turnOutputs.openFileTree')
            }
            title={
              isTreeOpen
                ? t('turnOutputs.closeFileTree')
                : t('turnOutputs.openFileTree')
            }
          >
            {isTreeOpen ? <FolderOpenIcon /> : <FolderIcon />}
          </button>
        </div>
      </div>
      {isFileListOpen && (
        <div
          ref={reviewContentRef}
          className={[
            styles.reviewContent,
            showTree ? '' : styles.reviewContentListOnly,
            showTree && isReviewStacked ? styles.reviewContentStacked : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={
            {
              '--review-list-width': `${reviewListWidth}px`,
            } as CSSProperties
          }
        >
          <div
            className={[
              styles.reviewList,
              expandedPath ? styles.reviewListWithExpanded : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {changes.map((change) => {
              const isExpanded = expandedPath === change.path;
              const canOpenPreview =
                onOpenFilePreview && isRenderedFilePath(change.path);
              const canDownload =
                onDownloadFile && isDownloadableReviewFilePath(change.path);
              return (
                <div
                  key={`${change.toolCallId}:${change.path}`}
                  className={[
                    styles.reviewItem,
                    isExpanded ? styles.reviewItemExpanded : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <div
                    className={styles.reviewRow}
                    data-selected={change.path === selectedPath || undefined}
                  >
                    <button
                      type="button"
                      className={styles.reviewRowToggle}
                      onClick={() => toggleDiff(change.path)}
                      aria-label={change.path}
                      aria-expanded={isExpanded}
                    />
                    <span className={styles.fileIcon}>
                      {fileExtensionLabel(change.path, workspaceCwd)}
                    </span>
                    <span className={styles.reviewFileName}>
                      <PathText
                        path={displayPath(change.path, workspaceCwd)}
                        title={change.path}
                      />
                      {canOpenPreview && (
                        <button
                          type="button"
                          className={styles.reviewOpenButton}
                          onClick={() => onOpenFilePreview?.(change)}
                          title={`${t('turnOutputs.preview')} ${change.path}`}
                        >
                          {t('turnOutputs.preview')}
                        </button>
                      )}
                      {canDownload && (
                        <button
                          type="button"
                          className={styles.reviewOpenButton}
                          onClick={() => void downloadFile(change)}
                          title={`${t('common.download')} ${change.path}`}
                          disabled={downloadingPaths.has(change.path)}
                        >
                          {t(
                            downloadingPaths.has(change.path)
                              ? 'common.downloading'
                              : 'common.download',
                          )}
                        </button>
                      )}
                    </span>
                    <LineStats
                      additions={change.additions}
                      deletions={change.deletions}
                      className={styles.lineStats}
                      additionsClassName={styles.additions}
                      deletionsClassName={styles.deletions}
                    />
                    <span
                      className={[
                        styles.chevron,
                        isExpanded ? styles.chevronOpen : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      aria-hidden="true"
                    >
                      <ChevronIcon />
                    </span>
                  </div>
                  {isExpanded && <DiffPreview change={change} />}
                </div>
              );
            })}
          </div>
          {showTree && !isReviewStacked && (
            <div
              className={styles.reviewSplitHandle}
              role="separator"
              aria-orientation="vertical"
              onPointerDown={handleReviewSplitResizeStart}
            />
          )}
          {showTree && (
            <div className={styles.tree}>
              {fileTree.children.map((child) => (
                <TreeNode
                  key={child.path}
                  node={child}
                  depth={0}
                  selectedPath={selectedPath}
                  workspaceCwd={workspaceCwd}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DiffPreview({ change }: { change: TurnOutputFileChange }) {
  const { t } = useI18n();
  if (change.diffs.length === 0) {
    return <div className={styles.diffEmpty}>{t('artifact.noDiff')}</div>;
  }
  const diffs = getDisplayDiffs(change.diffs);
  return (
    <div className={styles.diffPreview}>
      {diffs.map((diff, index) =>
        diff.fileDiff && !diff.fullContent ? (
          <DiffView key={index} diff={diff.fileDiff} />
        ) : (
          <CodeMirrorDiff
            key={index}
            oldText={diff.oldText}
            newText={diff.newText}
          />
        ),
      )}
    </div>
  );
}

function getDisplayDiffs(
  diffs: readonly TurnOutputFileDiff[],
): readonly TurnOutputFileDiff[] {
  for (let index = diffs.length - 1; index >= 0; index--) {
    const diff = diffs[index];
    if (diff?.fullContent) return diffs.slice(index);
  }
  return diffs;
}

function CodeMirrorDiff({
  oldText,
  newText,
}: {
  oldText: string;
  newText: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [isWide, setIsWide] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { t } = useI18n();

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const update = () => setIsWide(host.clientWidth >= 720);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || isWide === null) return;
    host.replaceChildren();
    setError(null);
    let cancelled = false;
    let view: { destroy(): void } | null = null;

    const extensions = [
      basicSetup,
      EditorView.editable.of(false),
      EditorState.readOnly.of(true),
      EditorView.lineWrapping,
    ];
    const diffConfig = { scanLimit: 1_000, timeout: 500 };
    const collapseUnchanged = { margin: 3, minSize: 8 };

    void import('@codemirror/merge')
      .then(({ MergeView, unifiedMergeView }) => {
        if (cancelled) return;
        try {
          if (isWide) {
            view = new MergeView({
              a: { doc: oldText, extensions },
              b: { doc: newText, extensions },
              parent: host,
              highlightChanges: true,
              gutter: true,
              revertControls: undefined,
              collapseUnchanged,
              diffConfig,
            });
            return;
          }

          view = new EditorView({
            doc: newText,
            extensions: [
              ...extensions,
              unifiedMergeView({
                original: oldText,
                highlightChanges: true,
                gutter: true,
                mergeControls: false,
                allowInlineDiffs: true,
                collapseUnchanged,
                diffConfig,
              }),
            ],
            parent: host,
          });
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
      view?.destroy();
    };
  }, [isWide, newText, oldText]);

  return (
    <div className={styles.codeMirrorDiffWrap}>
      <div ref={hostRef} className={styles.codeMirrorDiff} />
      {error && (
        <div className={styles.diffError}>
          {t('artifact.diffUnavailable', { error })}
        </div>
      )}
    </div>
  );
}

function TreeNode({
  node,
  depth,
  selectedPath,
  workspaceCwd,
}: {
  node: FileTreeNode;
  depth: number;
  selectedPath: string | null;
  workspaceCwd?: string;
}) {
  const isFile = Boolean(node.file);
  const [isOpen, setIsOpen] = useState(true);
  const { t } = useI18n();
  const rowClassName = [
    styles.treeRow,
    isFile ? styles.treeFile : styles.treeFolder,
  ]
    .filter(Boolean)
    .join(' ');
  const rowStyle = {
    paddingInlineStart: 10 + depth * 18,
    '--tree-row-line-left': `${19 + Math.max(0, depth - 1) * 18}px`,
  } as CSSProperties;
  const childrenStyle = {
    '--tree-children-line-left': `${19 + depth * 18}px`,
  } as CSSProperties;
  const rowContent = (
    <>
      <span className={styles.treeTwisty}>
        {!isFile && (
          <span
            className={[
              styles.treeChevron,
              isOpen ? '' : styles.treeChevronClosed,
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <TreeChevronIcon />
          </span>
        )}
      </span>
      <span className={styles.treeContent}>
        {isFile && (
          <span className={styles.fileIcon}>
            {fileExtensionLabel(node.path, workspaceCwd)}
          </span>
        )}
        <span className={styles.treeName}>{node.name}</span>
      </span>
      {node.file?.isArtifact && (
        <span className={styles.reviewBadge}>{t('artifact.badge')}</span>
      )}
    </>
  );

  return (
    <div className={styles.treeNode}>
      {isFile ? (
        <div
          className={rowClassName}
          data-selected={node.file?.path === selectedPath || undefined}
          data-depth={depth}
          style={rowStyle}
          title={node.path}
        >
          {rowContent}
        </div>
      ) : (
        <button
          type="button"
          className={rowClassName}
          data-depth={depth}
          style={rowStyle}
          title={node.path}
          aria-expanded={isOpen}
          onClick={() => setIsOpen((value) => !value)}
        >
          {rowContent}
        </button>
      )}
      {!isFile && isOpen && node.children.length > 0 && (
        <div className={styles.treeChildren} style={childrenStyle}>
          {node.children.map((child) => (
            <TreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              workspaceCwd={workspaceCwd}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function PathText({ path, title }: { path: string; title?: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [display, setDisplay] = useState(() => splitReviewPath(path));
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => setDisplay(compactReviewPath(path, node));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [path]);
  return (
    <span ref={ref} className={styles.reviewPath} title={title ?? path}>
      {display.prefix && (
        <span className={styles.pathPrefix}>{display.prefix}</span>
      )}
      <span className={styles.pathFileName}>{display.leaf}</span>
    </span>
  );
}

function splitReviewPath(path: string) {
  const slashIndex = path.lastIndexOf('/');
  return slashIndex < 0
    ? { prefix: '', leaf: path }
    : {
        prefix: path.slice(0, slashIndex + 1),
        leaf: path.slice(slashIndex + 1),
      };
}

let measureCanvas: HTMLCanvasElement | null = null;

function compactReviewPath(path: string, container: HTMLElement) {
  const full = splitReviewPath(path);
  const width = container.clientWidth;
  if (width <= 0) return full;
  const measure = createTextMeasurer(container);
  if (measure(path) <= width) return full;
  const parts = path.split('/').filter(Boolean);
  const leaf = parts.at(-1) ?? path;
  const fileWidth = measure(leaf);
  if (parts.length <= 1 || fileWidth + measure('.../') > width) {
    return { prefix: '', leaf };
  }
  let prefix = '.../';
  for (let dirCount = 1; dirCount < parts.length; dirCount++) {
    const dirs = parts.slice(parts.length - 1 - dirCount, -1);
    const candidate = `.../${dirs.join('/')}/`;
    if (measure(candidate) + fileWidth > width) break;
    prefix = candidate;
  }
  return { prefix, leaf };
}

function createTextMeasurer(element: HTMLElement) {
  measureCanvas ??= document.createElement('canvas');
  const context = measureCanvas.getContext('2d');
  const style = window.getComputedStyle(element);
  if (context) {
    context.font = [
      style.fontStyle,
      style.fontVariant,
      style.fontWeight,
      style.fontSize,
      style.fontFamily,
    ].join(' ');
  }
  return (text: string) => context?.measureText(text).width ?? text.length * 8;
}

function FolderIcon() {
  return (
    <svg
      className={styles.toolbarIcon}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="M3.5 7.5h6l1.6 2h9.4v8.2a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M3.5 7.5V5.8a1.5 1.5 0 0 1 1.5-1.5h4l1.8 2.1h7.2a1.5 1.5 0 0 1 1.5 1.5v1.6"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FolderOpenIcon() {
  return (
    <svg
      className={styles.toolbarIcon}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="M3.5 8.2V5.8A1.5 1.5 0 0 1 5 4.3h4l1.8 2.1h7.2a1.5 1.5 0 0 1 1.5 1.5v1.4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M4.8 19.7h12.9a2 2 0 0 0 1.9-1.4l2-7H6.4l-2.8 7.1a.9.9 0 0 0 1.2 1.3Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg
      className={styles.chevronIcon}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m6 4 4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TreeChevronIcon() {
  return (
    <svg
      className={styles.treeChevronIcon}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m4 6 4 4 4-4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ArtifactDetail({
  artifact,
  sourceSessionId,
  workspaceCwd,
  workspaceActions,
  previewContent,
  onInsertContext,
  onSnapshotSessionNotFound,
}: {
  artifact: DaemonSessionArtifact;
  sourceSessionId?: string;
  workspaceCwd?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  onInsertContext?: (text: string) => void;
  onSnapshotSessionNotFound?: () => void;
}) {
  const { t } = useI18n();
  const { artifactsProvider } = useWebShellCustomization();
  const openExternalLink = useExternalLinkOpener();
  const location = getArtifactLocation(artifact);
  const safeUrl = isSafeHref(artifact.url) ? artifact.url : undefined;
  const isAutomationSnapshot = isAutomationSnapshotArtifact(artifact);
  const isCodeReview = isCodeReviewArtifact(artifact);
  const canPreviewWorkspaceFile =
    !isArtifactContentReadBlocked(artifact as WebShellSessionArtifact) &&
    canPreviewWorkspaceArtifact(artifact);
  const imageMimeType = getArtifactImageMimeType(artifact);

  if (isWebPreviewSnapshotArtifact(artifact)) {
    return (
      <SavedWebPreview
        artifact={artifact}
        sourceSessionId={sourceSessionId}
        onSessionNotFound={onSnapshotSessionNotFound}
      />
    );
  }

  if (isCodeReview) {
    if (artifact.status !== 'available') {
      return <CodeReviewUnavailable status={artifact.status} />;
    }
    if (
      !canPreviewWorkspaceFile ||
      !artifact.workspacePath ||
      !workspaceActions
    ) {
      return <CodeReviewWorkspaceRequired />;
    }
    return (
      <CodeReviewArtifactDetail
        workspacePath={artifact.workspacePath}
        artifactVersion={getArtifactFreshnessKey(artifact)}
        workspaceActions={workspaceActions}
      />
    );
  }

  if (
    artifactsProvider &&
    canReadArtifactViaProvider(artifact, artifactsProvider) &&
    (!workspaceActions || !canPreviewWorkspaceFile)
  ) {
    return (
      <PreviewInsertScope onInsertContext={onInsertContext}>
        <ProviderArtifactPreview
          artifact={artifact as WebShellSessionArtifact}
          sourceSessionId={sourceSessionId}
          artifactsProvider={artifactsProvider}
          previewContent={previewContent}
          components={PROVIDER_PREVIEW_COMPONENTS}
        />
      </PreviewInsertScope>
    );
  }

  if (canPreviewWorkspaceFile && artifact.workspacePath && workspaceActions) {
    if (canPreviewVideo(artifact)) {
      const version = getArtifactFreshnessKey(artifact);
      return (
        <MediaArtifactPreview
          key={JSON.stringify([
            sourceSessionId,
            artifact.id,
            version,
            artifact.workspacePath,
          ])}
          workspacePath={artifact.workspacePath}
          workspaceCwd={workspaceCwd}
          artifactVersion={version}
          workspaceActions={workspaceActions}
          mimeType={
            /\.mov$/i.test(artifact.workspacePath)
              ? 'video/quicktime'
              : 'video/mp4'
          }
          videoArtifact={artifact}
          fallback={
            <DownloadableWorkspaceArtifact
              artifact={artifact}
              workspaceActions={workspaceActions}
            />
          }
        />
      );
    }
    if (
      isDownloadOnlyWorkspaceArtifact(artifact) ||
      ((isDocxFile(artifact.workspacePath, artifact.mimeType) ||
        isExcelFile(artifact.workspacePath, artifact.mimeType) ||
        isDelimitedTableFile(artifact.workspacePath, artifact.mimeType) ||
        isPdfArtifact(artifact)) &&
        artifact.status !== 'available' &&
        artifact.status !== 'changed')
    ) {
      return (
        <DownloadableWorkspaceArtifact
          artifact={artifact}
          workspaceActions={workspaceActions}
        />
      );
    }
    return (
      <PreviewInsertScope onInsertContext={onInsertContext}>
        <WorkspaceFilePreview
          workspacePath={artifact.workspacePath}
          workspaceCwd={workspaceCwd}
          artifactVersion={getArtifactFreshnessKey(artifact)}
          workspaceActions={workspaceActions}
          previewContent={previewContent}
          previewSizeBytes={artifact.sizeBytes}
          previewMimeType={
            isPdfArtifact(artifact) ? 'application/pdf' : artifact.mimeType
          }
          imageMimeType={imageMimeType}
          showDownloadBar={
            Boolean(workspaceActions) &&
            (artifact.status === 'available' || artifact.status === 'changed')
          }
          previewKind={
            isHtmlArtifact(artifact)
              ? 'html'
              : isMarkdownArtifact(artifact)
                ? 'markdown'
                : imageMimeType
                  ? 'image'
                  : delimitedPreviewKind(
                      artifact.workspacePath,
                      artifact.mimeType,
                    )
          }
        />
      </PreviewInsertScope>
    );
  }

  return (
    <div className={styles.detail}>
      <div className={styles.section}>
        <div className={styles.sectionTitle}>
          {isAutomationSnapshot
            ? t('artifact.automationSnapshot')
            : t('artifact.detailTitle')}
        </div>
        <div className={styles.fieldGrid}>
          <Field
            label={t('artifact.field.type')}
            value={artifactProtocolValue(
              'kind',
              artifactKindLabel(artifact.kind, artifact.workspacePath),
              t,
            )}
          />
          <Field
            label={t('artifact.field.storage')}
            value={artifactProtocolValue('storage', artifact.storage, t)}
          />
          <Field
            label={t('artifact.field.status')}
            value={artifactProtocolValue('status', artifact.status, t)}
          />
          <Field
            label={t('artifact.field.source')}
            value={artifactProtocolValue('source', artifact.source, t)}
          />
          <Field
            label={t('artifact.field.size')}
            value={formatArtifactSize(artifact.sizeBytes)}
          />
          <Field
            label={t('artifact.field.created')}
            value={artifactTime(artifact.createdAt)}
            title={artifact.createdAt}
          />
          <Field
            label={t('artifact.field.updated')}
            value={artifactTime(artifact.updatedAt)}
            title={artifact.updatedAt}
          />
          {artifact.toolName && (
            <Field label={t('artifact.field.tool')} value={artifact.toolName} />
          )}
          {artifact.toolCallId && (
            <Field
              label={t('artifact.field.toolCall')}
              value={artifact.toolCallId}
            />
          )}
          {getDeliverableDetailFields(
            artifact as WebShellSessionArtifact,
            t,
          ).map((field) => (
            <Field key={field.key} label={field.label} value={field.value} />
          ))}
        </div>
      </div>

      {artifact.description && (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            {t('artifact.descriptionSection')}
          </div>
          <div className={styles.description}>{artifact.description}</div>
        </div>
      )}

      {isAutomationSnapshot && artifact.metadata && (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            {t('artifact.detailsSection')}
          </div>
          <div className={styles.fieldGrid}>
            {metadataField(
              artifact.metadata,
              'automationId',
              t('artifact.automationId'),
            )}
            {metadataField(
              artifact.metadata,
              'schedule',
              t('artifact.schedule'),
            )}
            {metadataField(
              artifact.metadata,
              'timezone',
              t('artifact.timezone'),
            )}
            {metadataField(
              artifact.metadata,
              'status',
              t('artifact.field.status'),
            )}
            {metadataField(
              artifact.metadata,
              'nextRunAt',
              t('artifact.nextRun'),
              true,
              typeof artifact.metadata.timezone === 'string'
                ? artifact.metadata.timezone
                : undefined,
            )}
            {metadataField(
              artifact.metadata,
              'prompt',
              t('scheduledTasks.prompt'),
            )}
          </div>
        </div>
      )}

      {(location || safeUrl) && (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            {t('artifact.locationSection')}
          </div>
          {safeUrl ? (
            <div className={styles.locationRow}>
              <a
                className={styles.link}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openExternalLink(event, safeUrl)}
              >
                {safeUrl}
              </a>
              <a
                className={styles.openButton}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openExternalLink(event, safeUrl)}
              >
                {t('artifact.openLink')}
              </a>
            </div>
          ) : (
            <div className={styles.meta}>{location}</div>
          )}
        </div>
      )}
    </div>
  );
}

function CodeReviewUnavailable({ status }: { status: string }) {
  const { t } = useI18n();
  return (
    <div className={styles.previewError} role="alert">
      {t('codeReview.unavailable', { status })}
    </div>
  );
}

function CodeReviewWorkspaceRequired() {
  const { t } = useI18n();
  return (
    <div className={styles.previewError} role="alert">
      {t('codeReview.workspaceRequired')}
    </div>
  );
}

function DownloadableWorkspaceArtifact({
  artifact,
  workspaceActions,
}: {
  artifact: Pick<
    DaemonSessionArtifact,
    'kind' | 'workspacePath' | 'mimeType' | 'sizeBytes' | 'status'
  >;
  workspaceActions: ArtifactWorkspaceActions;
}) {
  const { t } = useI18n();
  const [error, setError] = useState<string | undefined>();
  const location = artifact.workspacePath;
  const { downloading, startDownload } = useWorkspaceFileDownload({
    workspacePath: artifact.workspacePath,
    workspaceActions,
    mimeType: artifact.mimeType,
    formatError: (err) => (err instanceof Error ? err.message : String(err)),
    onError: setError,
  });

  return (
    <div className={styles.detail}>
      <div className={styles.section}>
        <div className={styles.sectionTitle}>{t('common.download')}</div>
        <div className={styles.fieldGrid}>
          <Field
            label={t('artifact.field.type')}
            value={artifactProtocolValue(
              'kind',
              artifactKindLabel(artifact.kind, artifact.workspacePath),
              t,
            )}
          />
          <Field
            label={t('artifact.field.size')}
            value={formatArtifactSize(artifact.sizeBytes)}
          />
          {location ? (
            <Field label={t('artifact.locationSection')} value={location} />
          ) : null}
          {artifact.status !== 'available' && artifact.status !== 'changed' ? (
            <Field
              label={t('artifact.field.status')}
              value={artifactProtocolValue(
                'status',
                artifact.status ?? 'missing',
                t,
              )}
            />
          ) : null}
        </div>
        <div className={styles.downloadRow}>
          <button
            type="button"
            className={styles.downloadButton}
            onClick={startDownload}
            disabled={
              downloading ||
              (artifact.status !== 'available' && artifact.status !== 'changed')
            }
          >
            {downloading ? t('common.downloading') : t('common.download')}
          </button>
        </div>
        {error && <div className={styles.previewError}>{error}</div>}
      </div>
    </div>
  );
}

function SourceDetail({
  tab,
}: {
  tab: Extract<ArtifactPanelTab, { kind: 'source' }>;
}) {
  const { t } = useI18n();
  const connection = useConnection();
  const target = useArtifactWorkspaceTarget(tab.workspaceCwd);
  const workspaceActions = target?.actions;
  const openExternal = useExternalLinkOpener();
  const [attempt, setAttempt] = useState(0);
  const resolveSession = useContext(SessionSourceNavigation);
  const [data, setData] = useState<Blob>();
  const [error, setError] = useState<string>();
  const [downloadUrl, setDownloadUrl] = useState<string>();
  const source = tab.source;
  const locator = source.locator;
  const valid =
    tab.owner.isCurrent() &&
    connection.sessionId === tab.sourceSessionId &&
    connection.capabilities?.features.includes('session_sources') &&
    (locator.type !== 'session' ||
      connection.capabilities.features.includes('session_source_sessions')) &&
    target?.workspaceId === tab.workspaceId &&
    (Boolean(target) ||
      (tab.workspaceCwd === undefined && locator.type !== 'workspace_file')) &&
    (locator.type !== 'workspace_file' ||
      source.workspaceCwd === connection.workspaceCwd);
  const path =
    locator.type === 'workspace_file'
      ? locator.workspacePath
      : locator.type === 'attachment'
        ? locator.attachmentId
        : '';
  const isPdf = isPdfArtifact({ workspacePath: path });
  const owner = tab.owner;
  const handlePreviewError = useCallback(
    (error: string) => {
      if (owner.isCurrent()) setError(error);
    },
    [owner],
  );
  const previewWorkspaceActions = useMemo(() => {
    if (!workspaceActions || !isPdf || locator.type !== 'workspace_file')
      return workspaceActions;
    const readWithOwner = async <T,>(read: () => Promise<T>): Promise<T> => {
      if (!owner.isCurrent()) throw new Error(t('sources.unavailable'));
      const result = await read();
      if (!owner.isCurrent()) throw new Error(t('sources.unavailable'));
      return result;
    };
    return {
      ...workspaceActions,
      stat: (path: string) => readWithOwner(() => workspaceActions.stat(path)),
      readFileBytes: (
        ...args: Parameters<ArtifactWorkspaceActions['readFileBytes']>
      ) => readWithOwner(() => workspaceActions.readFileBytes(...args)),
    };
  }, [workspaceActions, isPdf, locator.type, owner, t]);
  useEffect(() => {
    let cancelled = false;
    setData(undefined);
    setError(undefined);
    setDownloadUrl(undefined);
    if (!valid || locator.type !== 'attachment') return;
    const load = async () => {
      const attachment = await tab.sessionActions.readAttachment(
        locator.attachmentId,
      );
      if (cancelled || !owner.isCurrent()) return;
      const bytes = Uint8Array.from(atob(attachment.data), (character) =>
        character.charCodeAt(0),
      );
      setData(new Blob([bytes], { type: attachment.mimeType }));
    };
    void load().catch((err: unknown) => {
      if (!cancelled && owner.isCurrent()) setError(extractErrorDetail(err));
    });
    return () => {
      cancelled = true;
    };
  }, [attempt, valid, locator, owner, tab.sessionActions]);
  if (valid && locator.type === 'session') {
    const open = resolveSession(locator);
    return (
      <div className="flex flex-col items-start gap-3 break-all p-4">
        <h3>{source.title}</h3>
        <p className="text-sm text-muted-foreground">
          {sourceLocation({ type: 'source', source })}
        </p>
        {open ? (
          <Button type="button" onClick={open}>
            {t('sources.openSession')}
          </Button>
        ) : (
          <span className="text-muted-foreground">
            {t('sources.displayOnly')}
          </span>
        )}
      </div>
    );
  }
  if (valid && locator.type === 'url')
    return (
      <div className="flex flex-col gap-3 p-4">
        <h3>{source.title}</h3>
        {source.description && <p>{source.description}</p>}
        <p className="break-all text-sm text-muted-foreground">{locator.url}</p>
        {isSafeHref(locator.url) && (
          <a
            className="text-primary underline"
            href={locator.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => openExternal(event, locator.url)}
          >
            {t('sources.openOriginal')}
          </a>
        )}
      </div>
    );
  if (!valid || (!target && locator.type !== 'attachment'))
    return (
      <div className={styles.empty} role="alert">
        {t('sources.unavailable')}
      </div>
    );
  const unsupported =
    locator.type === 'workspace_file' &&
    !isPdf &&
    isDownloadOnlyWorkspaceArtifact({ workspacePath: path });
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="truncate text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {downloadUrl && (
            <Button variant="ghost" size="icon-sm" asChild>
              <a
                href={downloadUrl}
                download={source.title}
                aria-label={t('artifact.downloadFile', {
                  name: source.title,
                })}
                title={t('common.download')}
              >
                <DownloadIcon />
              </a>
            </Button>
          )}
          {error && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('common.retry')}
            </Button>
          )}
        </div>
      </div>
      {error ? (
        <div className={styles.previewError} role="alert">
          {error}
        </div>
      ) : unsupported ? (
        <div className="p-4">
          <p>{t('attachment.previewUnsupported')}</p>
          <Button
            onClick={() =>
              void downloadWorkspaceFile(
                workspaceActions!,
                path,
                'application/octet-stream',
                () => !tab.owner.isCurrent(),
              ).catch((err: unknown) => {
                if (tab.owner.isCurrent()) setError(extractErrorDetail(err));
              })
            }
          >
            {t('common.download')}
          </Button>
        </div>
      ) : locator.type === 'attachment' && !data ? (
        <div className={styles.empty} role="status">
          {t('common.loading')}
        </div>
      ) : data &&
        !isDocxFile(path, data.type) &&
        !isExcelFile(path, data.type) &&
        !isPdfArtifact({ workspacePath: path, mimeType: data.type }) &&
        !normalizeTextMediaType(data.type, path) ? (
        <SourceBlobPreview
          data={data}
          title={source.title}
          onDownloadUrl={setDownloadUrl}
          showDownload={false}
          image={
            Boolean(getImageMimeTypeFromPath(path)) &&
            data.type.startsWith('image/')
          }
        />
      ) : (
        <div className="relative min-h-0 flex-1 overflow-auto">
          <WorkspaceFilePreview
            key={attempt}
            workspacePath={path}
            workspaceCwd={tab.workspaceCwd}
            workspaceActions={previewWorkspaceActions!}
            onLoadError={handlePreviewError}
            previewData={data}
            previewOnly={locator.type === 'attachment'}
            downloadName={
              locator.type === 'attachment' ? source.title : undefined
            }
            previewMimeType={data?.type}
            previewKind={
              /\.html?$/i.test(path) ||
              normalizeArtifactMimeType(data?.type) === 'text/html'
                ? 'source'
                : undefined
            }
          />
        </div>
      )}
    </div>
  );
}

function SourceBlobPreview({
  data,
  title,
  image,
  onDownloadUrl,
  showDownload = true,
}: {
  data: Blob;
  title: string;
  image: boolean;
  onDownloadUrl?: (url: string) => void;
  showDownload?: boolean;
}) {
  const [url, setUrl] = useState<string>();
  const { t } = useI18n();
  useEffect(() => {
    const objectUrl = URL.createObjectURL(data);
    setUrl(objectUrl);
    onDownloadUrl?.(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [data, onDownloadUrl]);
  return url ? (
    <div className={styles.imagePreviewWrap}>
      {image ? (
        <img className={styles.imagePreview} src={url} alt={title} />
      ) : (
        <UnsupportedAttachmentPreview
          name={title}
          mimeType={data.type}
          size={data.size}
        />
      )}
      {showDownload && (
        <a
          href={url}
          download={title}
          aria-label={t('artifact.downloadFile', { name: title })}
        >
          <DownloadIcon />
        </a>
      )}
    </div>
  ) : null;
}

function WorkspaceFilePreview({
  workspacePath,
  workspaceCwd,
  artifactVersion,
  workspaceActions: actions,
  previewContent,
  previewSizeBytes,
  previewData,
  previewMimeType,
  imageMimeType,
  previewKind,
  previewOnly,
  showDownloadBar,
  onLoadError,
  location,
  sourceRenderer,
  downloadName,
}: {
  location?: FilePreviewLocation;
  sourceRenderer?: (content: string) => ReactNode;
  downloadName?: string;
  workspacePath: string;
  workspaceCwd?: string;
  artifactVersion?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  previewSizeBytes?: number;
  previewData?: Blob;
  previewMimeType?: string;
  imageMimeType?: string;
  previewKind?: 'html' | 'markdown' | 'image' | 'delimited' | 'source';
  previewOnly?: boolean;
  showDownloadBar?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const workspaceActions = useMemo<ArtifactWorkspaceActions | undefined>(() => {
    if (!actions) return undefined;
    return {
      ...actions,
      async stat(path) {
        try {
          return await actions.stat(path);
        } catch (error) {
          if (error instanceof Error && /\bENOENT\b/.test(error.message)) {
            throw new Error(
              tRef.current('rightPanel.savedContentUnavailable'),
              { cause: error },
            );
          }
          throw error;
        }
      },
    };
  }, [actions]);
  if (isDocxFile(workspacePath, previewMimeType || previewData?.type)) {
    return (
      <DocxPreview
        workspacePath={workspacePath}
        workspaceActions={workspaceActions}
        data={previewData}
        artifactVersion={artifactVersion}
        downloadName={downloadName}
      />
    );
  }
  if (isExcelFile(workspacePath, previewMimeType || previewData?.type)) {
    return (
      <ErrorBoundary
        resetKeys={[
          workspacePath,
          workspaceActions,
          previewData,
          artifactVersion,
        ]}
        fallback={
          <div>
            <div role="alert" className={styles.previewError}>
              {t('excel.invalid')}
            </div>
            {previewData ? (
              <SourceBlobPreview
                data={previewData}
                title={workspacePath.split(/[/\\]/).pop()!}
                image={false}
              />
            ) : workspaceActions ? (
              <DownloadableWorkspaceArtifact
                key={workspacePath}
                artifact={{
                  workspacePath,
                  kind: 'document',
                  mimeType: previewMimeType,
                  status: 'available',
                }}
                workspaceActions={workspaceActions}
              />
            ) : null}
          </div>
        }
      >
        <Suspense
          fallback={
            <div className={styles.empty} role="status">
              {t('common.loading')}
            </div>
          }
        >
          <SpreadsheetPreview
            key={JSON.stringify([workspacePath, artifactVersion])}
            workspacePath={workspacePath}
            workspaceActions={workspaceActions}
            data={previewData}
            artifactVersion={artifactVersion}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }
  if (previewData) {
    return (
      <AttachmentBlobPreview
        workspacePath={workspacePath}
        workspaceActions={workspaceActions}
        data={previewData}
        mimeType={previewMimeType}
        previewKind={previewKind}
        onLoadError={onLoadError}
      />
    );
  }
  if (
    isPdfArtifact({ workspacePath, mimeType: previewMimeType }) &&
    workspaceActions
  ) {
    return (
      <WorkspacePdfPreview
        workspacePath={workspacePath}
        artifactVersion={artifactVersion}
        workspaceActions={workspaceActions}
        onLoadError={onLoadError}
      />
    );
  }
  const path = workspacePath.toLowerCase();
  const resolvedImageMimeType =
    imageMimeType ?? getImageMimeTypeFromPath(workspacePath);
  const resolvedPreviewKind =
    previewKind ??
    (path.endsWith('.html') || path.endsWith('.htm')
      ? 'html'
      : path.endsWith('.md') || path.endsWith('.markdown')
        ? 'markdown'
        : resolvedImageMimeType
          ? 'image'
          : delimitedPreviewKind(workspacePath, previewMimeType));
  if (
    resolvedPreviewKind === 'image' &&
    resolvedImageMimeType &&
    workspaceActions
  ) {
    return (
      <MediaArtifactPreview
        workspacePath={workspacePath}
        workspaceCwd={workspaceCwd}
        artifactVersion={artifactVersion}
        workspaceActions={workspaceActions}
        mimeType={resolvedImageMimeType}
        onLoadError={onLoadError}
      />
    );
  }
  const commonProps = {
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewOnly,
    onLoadError,
  };
  const preview =
    resolvedPreviewKind === 'html' ? (
      <HtmlArtifactPreview
        {...commonProps}
        previewSizeBytes={previewSizeBytes}
      />
    ) : resolvedPreviewKind === 'markdown' ? (
      <MarkdownArtifactPreview
        key={JSON.stringify([workspacePath, artifactVersion])}
        {...commonProps}
        previewSizeBytes={previewSizeBytes}
      />
    ) : resolvedPreviewKind === 'delimited' ? (
      <DelimitedTablePreview
        key={JSON.stringify([workspacePath, artifactVersion])}
        {...commonProps}
        previewSizeBytes={previewSizeBytes}
        mimeType={previewMimeType}
        renderSource={(rawContent) => (
          <FileArtifactPreview
            {...commonProps}
            previewContent={rawContent}
            previewOnly
            sourceRenderer={sourceRenderer}
          />
        )}
      />
    ) : (
      <FileArtifactPreview
        {...commonProps}
        location={location}
        sourceRenderer={sourceRenderer}
      />
    );
  if (showDownloadBar && !previewOnly && workspaceActions) {
    return (
      <WorkspaceFileDownloadFrame
        workspacePath={workspacePath}
        workspaceActions={workspaceActions}
        mimeType={previewMimeType}
      >
        {preview}
      </WorkspaceFileDownloadFrame>
    );
  }
  return preview;
}

function AttachmentBlobPreview({
  workspacePath,
  workspaceActions,
  data,
  mimeType,
  previewKind,
  onLoadError,
}: {
  workspacePath: string;
  workspaceActions?: ArtifactWorkspaceActions;
  data: Blob;
  mimeType?: string;
  previewKind?: 'html' | 'markdown' | 'image' | 'delimited' | 'source';
  onLoadError?: (error: string) => void;
}) {
  const resolvedMimeType = (mimeType || data.type || 'application/octet-stream')
    .split(';', 1)[0]!
    .trim()
    .toLowerCase();
  if (isPdfArtifact({ workspacePath, mimeType: resolvedMimeType })) {
    return (
      <PdfAttachmentPreview
        data={data}
        mimeType="application/pdf"
        title={workspacePath}
      />
    );
  }
  if (!normalizeTextMediaType(resolvedMimeType, workspacePath)) {
    return (
      <UnsupportedAttachmentPreview
        name={workspacePath}
        mimeType={resolvedMimeType}
        size={data.size}
      />
    );
  }
  return (
    <TextAttachmentPreview
      workspacePath={workspacePath}
      workspaceActions={workspaceActions}
      data={data}
      mimeType={resolvedMimeType}
      previewKind={previewKind}
      onLoadError={onLoadError}
    />
  );
}

function TextAttachmentPreview({
  workspacePath,
  workspaceActions,
  data,
  mimeType,
  previewKind,
  onLoadError,
}: {
  workspacePath: string;
  workspaceActions?: ArtifactWorkspaceActions;
  data: Blob;
  mimeType?: string;
  previewKind?: 'html' | 'markdown' | 'image' | 'delimited' | 'source';
  onLoadError?: (error: string) => void;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const reader = new FileReader();
    setContent(undefined);
    setError(undefined);
    reader.onload = () => setContent(String(reader.result ?? ''));
    reader.onerror = () => {
      const message = t('attachment.readFailed');
      setError(message);
      onLoadError?.(message);
    };
    reader.readAsText(data);
    return () => {
      if (reader.readyState === FileReader.LOADING) reader.abort();
    };
  }, [data, onLoadError, t]);
  if (error) return <div className={styles.previewError}>{error}</div>;
  if (content === undefined) {
    return <div className={styles.empty}>{t('attachment.loadingFile')}</div>;
  }
  return (
    <WorkspaceFilePreview
      workspacePath={workspacePath}
      workspaceActions={workspaceActions}
      previewContent={content}
      previewSizeBytes={data.size}
      previewMimeType={mimeType}
      previewOnly
      previewKind={previewKind}
    />
  );
}

const PROVIDER_PREVIEW_COMPONENTS = {
  WorkspaceFilePreview,
  TextAttachmentPreview,
  SourceBlobPreview,
};

function WorkspacePdfPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  onLoadError?: (error: string) => void;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(
    () => ({ workspacePath, workspaceActions, artifactVersion, attempt }),
    [workspacePath, workspaceActions, artifactVersion, attempt],
  );
  const [fullPreviewRequest, setFullPreviewRequest] =
    useState<typeof request>();
  const [result, setResult] = useState<
    { request: typeof request } & (
      | { kind: 'range'; initialStat: DaemonFileStat }
      | { kind: 'native'; data: Blob }
      | { kind: 'error'; message: string }
    )
  >();
  const fullPreviewRequested = fullPreviewRequest === request;
  useEffect(() => {
    let cancelled = false;
    setResult(undefined);
    const { workspacePath, workspaceActions } = request;
    const load = async () => {
      const initialStat = await workspaceActions.stat(workspacePath);
      if (cancelled) return;
      if (
        !fullPreviewRequested &&
        initialStat.type === 'file' &&
        initialStat.sizeBytes >= MIN_PDF_RANGE_PREVIEW_BYTES &&
        initialStat.sizeBytes <= MAX_WORKSPACE_FILE_BLOB_BYTES
      ) {
        setResult({ request, kind: 'range', initialStat });
        return;
      }
      const data = await readWorkspaceFileAsBlob(
        workspaceActions.readFileBytes,
        workspacePath,
        'application/pdf',
        {
          statFile: workspaceActions.stat,
          initialStat,
          isCancelled: () => cancelled,
        },
      );
      if (!cancelled) setResult({ request, kind: 'native', data });
    };
    void load().catch((err: unknown) => {
      if (cancelled) return;
      const message = extractErrorDetail(err);
      setResult({ request, kind: 'error', message });
      onLoadError?.(message);
    });
    return () => {
      cancelled = true;
    };
  }, [request, fullPreviewRequested, onLoadError]);
  const preview = result?.request === request ? result : undefined;
  if (preview?.kind === 'error') {
    return (
      <div className={styles.empty}>
        <div role="alert" className={styles.previewError}>
          {preview.message}
        </div>
        <Button onClick={() => setAttempt((value) => value + 1)}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  const loading = (
    <div className={styles.empty} role="status">
      {t('attachment.loadingPreview')}
    </div>
  );
  if (preview?.kind === 'range' && !fullPreviewRequested) {
    const openFull = () => setFullPreviewRequest(request);
    return (
      <ErrorBoundary
        label="workspace PDF preview"
        fallback={(error) => (
          <div className={styles.empty}>
            <div role="alert" className={styles.previewError}>
              {t('artifact.previewFailed', {
                message: extractErrorDetail(error),
              })}
            </div>
            <Button onClick={openFull}>{t('pdf.openFull')}</Button>
          </div>
        )}
      >
        <Suspense fallback={loading}>
          <WorkspacePdfRangePreview
            workspacePath={workspacePath}
            workspaceActions={workspaceActions}
            initialStat={preview.initialStat}
            onOpenFull={openFull}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return preview?.kind === 'native' ? (
    <PdfAttachmentPreview
      data={preview.data}
      mimeType="application/pdf"
      title={workspacePath}
    />
  ) : (
    loading
  );
}

function UnsupportedAttachmentPreview({
  name,
  mimeType,
  size,
}: {
  name: string;
  mimeType: string;
  size: number;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.unsupportedAttachmentPreview}>
      <FileTypeIcon name={name} mimeType={mimeType} aria-hidden="true" />
      <div>{t('attachment.previewUnsupported')}</div>
      <div className={styles.unsupportedAttachmentMeta}>
        {mimeType} · {formatArtifactSize(size)}
      </div>
    </div>
  );
}

function useWorkspaceFileContent({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewOnly,
  onLoadError,
  maxPreviewBytes,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
  maxPreviewBytes?: number;
}) {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const [content, setContent] = useState<string | null>(previewContent ?? null);
  const [sizeBytes, setSizeBytes] = useState<number>();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setContent(previewContent ?? null);
    setError(null);
    setSizeBytes(undefined);
    if (previewOnly || !workspaceActions) return undefined;
    workspaceActions
      .stat(workspacePath)
      .then((stat) => {
        if (cancelled) return;
        if (stat.type === 'directory') {
          throw new Error(tRef.current('artifact.directoryUnsupported'));
        }
        if (maxPreviewBytes !== undefined && stat.sizeBytes > maxPreviewBytes)
          throw new Error(tRef.current('files.sourceTooLarge'));
        return workspaceActions.readWorkspaceFile(workspacePath, {
          maxBytes: 256 * 1024,
        });
      })
      .then(async (file) => {
        if (cancelled || !file || !file.truncated) return file;
        const blob = await readWorkspaceFileAsBlob(
          (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
          workspacePath,
          'application/octet-stream',
          {
            statFile: (filePath) => workspaceActions.stat(filePath),
            isCancelled: () => cancelled,
            maxBytes: maxPreviewBytes,
          },
        );
        return {
          sizeBytes: blob.size,
          content: new TextDecoder(file.encoding || 'utf-8').decode(
            await blob.arrayBuffer(),
          ),
        };
      })
      .then((file) => {
        if (cancelled || !file) return;
        setSizeBytes(file.sizeBytes);
        setContent(file.content);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onLoadError?.(message);
      });
    return () => {
      cancelled = true;
    };
  }, [
    artifactVersion,
    previewContent,
    previewOnly,
    onLoadError,
    workspaceActions,
    workspacePath,
    maxPreviewBytes,
  ]);

  return { content, error, sizeBytes };
}

function HtmlArtifactPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewSizeBytes,
  previewOnly,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  previewSizeBytes?: number;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const { content, error, sizeBytes } = useWorkspaceFileContent({
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewOnly,
    onLoadError,
  });

  const { t } = useI18n();
  return (
    <div className={styles.htmlPreviewWrap}>
      {content === null ? (
        !error && (
          <div className={styles.empty}>{t('attachment.loadingPreview')}</div>
        )
      ) : (
        <LargeDocumentPreview
          content={content}
          sizeBytes={sizeBytes ?? previewSizeBytes}
          workspacePath={workspacePath}
          workspaceActions={workspaceActions}
        >
          {() => (
            <RenderedHtmlPreview
              content={content}
              workspacePath={workspacePath}
            />
          )}
        </LargeDocumentPreview>
      )}
      {error && <div className={styles.previewError}>{error}</div>}
    </div>
  );
}

function RenderedHtmlPreview({
  content,
  workspacePath,
}: {
  content: string;
  workspacePath: string;
}) {
  const { t } = useI18n();
  const title = t('artifact.previewTitle', { path: workspacePath });
  const [previewBody, setPreviewBody] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setPreviewBody(null);
    setError(null);
    void loadArtifactPreviewBody(content, controller.signal).then(
      (body) => {
        if (!controller.signal.aborted) setPreviewBody(body);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setError(extractErrorDetail(error));
      },
    );
    return () => controller.abort();
  }, [content]);
  const document = useMemo(
    () =>
      previewBody === null ? null : wrapArtifactPreview(previewBody, title),
    [previewBody, title],
  );
  if (error)
    return (
      <div className={styles.previewError}>
        {t('artifact.previewFailed', { message: error })}
      </div>
    );
  if (document === null)
    return <div className={styles.empty}>{t('attachment.loadingPreview')}</div>;
  return (
    <iframe
      className={styles.htmlPreview}
      referrerPolicy="no-referrer"
      sandbox="allow-scripts"
      srcDoc={document}
      title={title}
    />
  );
}

function FileArtifactPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewOnly,
  onLoadError,
  location,
  sourceRenderer,
}: {
  location?: FilePreviewLocation;
  sourceRenderer?: (content: string) => ReactNode;
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const { content, error } = useWorkspaceFileContent({
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewOnly,
    onLoadError,
    maxPreviewBytes: sourceRenderer ? 4 * 1024 * 1024 : undefined,
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host || content === null) return;
    host.replaceChildren();
    setRenderError(null);
    let view: EditorView;
    try {
      view = new EditorView({
        doc: content,
        extensions: [
          basicSetup,
          EditorView.editable.of(false),
          EditorState.readOnly.of(true),
          EditorView.lineWrapping,
        ],
        parent: host,
      });
    } catch (err) {
      setRenderError(err instanceof Error ? err.message : String(err));
      return undefined;
    }
    applyFilePreviewLocation(view, location);
    return () => view.destroy();
  }, [content, sourceRenderer, location]);

  const { t } = useI18n();
  return (
    <div className={styles.filePreviewWrap}>
      {content === null ? (
        !error && (
          <div className={styles.empty}>{t('attachment.loadingFile')}</div>
        )
      ) : sourceRenderer ? (
        <div className={styles.codeMirrorFile}>{sourceRenderer(content)}</div>
      ) : (
        <div ref={hostRef} className={styles.codeMirrorFile} />
      )}
      {(error || renderError) && (
        <div className={styles.previewError}>{error || renderError}</div>
      )}
    </div>
  );
}

function LargeDocumentPreview({
  content,
  sizeBytes,
  workspacePath,
  workspaceActions,
  children,
}: {
  content: string;
  sizeBytes?: number;
  workspacePath: string;
  workspaceActions?: ArtifactWorkspaceActions;
  children: () => ReactNode;
}) {
  const { t } = useI18n();
  const [renderedContent, setRenderedContent] = useState<string | null>(null);
  const large = useMemo(
    () =>
      (sizeBytes ?? new TextEncoder().encode(content).byteLength) > 1024 * 1024,
    [content, sizeBytes],
  );
  if (!large) return children();
  const rendered = renderedContent === content;
  return (
    <div className="absolute inset-3 flex min-h-0 flex-col gap-2">
      <div className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
        <span>{t('artifact.longDocument')}</span>
        <Button
          className="ms-auto shrink-0"
          variant="outline"
          size="sm"
          onClick={() => setRenderedContent(rendered ? null : content)}
        >
          {t(rendered ? 'artifact.showSource' : 'artifact.renderFullPreview')}
        </Button>
      </div>
      <div className="relative min-h-0 flex-1 overflow-auto">
        {rendered ? (
          children()
        ) : (
          <FileArtifactPreview
            workspacePath={workspacePath}
            workspaceActions={workspaceActions}
            previewContent={content}
            previewOnly
          />
        )}
      </div>
    </div>
  );
}

function MarkdownArtifactPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewSizeBytes,
  previewOnly,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  previewSizeBytes?: number;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const { content, error, sizeBytes } = useWorkspaceFileContent({
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewOnly,
    onLoadError,
  });

  const { t } = useI18n();
  return (
    <div className={styles.htmlPreviewWrap}>
      {content === null ? (
        !error && (
          <div className={styles.empty}>{t('attachment.loadingPreview')}</div>
        )
      ) : (
        <LargeDocumentPreview
          content={content}
          sizeBytes={sizeBytes ?? previewSizeBytes}
          workspacePath={workspacePath}
          workspaceActions={workspaceActions}
        >
          {() => (
            <MarkdownSelectionMenu
              className={styles.markdownPreviewWrap}
              content={content}
              workspacePath={workspacePath}
            >
              <MarkdownSourceContext.Provider
                value={{ path: workspacePath, version: artifactVersion }}
              >
                <Markdown content={content} />
              </MarkdownSourceContext.Provider>
            </MarkdownSelectionMenu>
          )}
        </LargeDocumentPreview>
      )}
      {error && <div className={styles.previewError}>{error}</div>}
    </div>
  );
}

function Field({
  label,
  value,
  title,
}: {
  label: string;
  value?: string;
  title?: string;
}) {
  if (!value) return null;
  return (
    <>
      <span className={styles.fieldLabel}>{label}</span>
      <span className={styles.fieldValue} title={title}>
        {value}
      </span>
    </>
  );
}

function formatLocalDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatLocalUtcOffset(ms: number): string {
  const offsetMinutes = -new Date(ms).getTimezoneOffset();
  if (offsetMinutes === 0) return 'UTC';
  const sign = offsetMinutes > 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function formatDateTimeInZone(ms: number, timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const pick = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value;
    const year = pick('year');
    const month = pick('month');
    const day = pick('day');
    const rawHour = pick('hour');
    const minute = pick('minute');
    const second = pick('second');
    if (!year || !month || !day || !rawHour || !minute || !second) return null;
    const hour = rawHour === '24' ? '00' : rawHour;
    return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
  } catch {
    return null;
  }
}

// Daemon timestamps are ISO 8601 UTC; always include the date on record
// fields (touch devices cannot hover for the full ISO), keeping the raw
// string as the hover title.
function artifactTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : formatLocalDateTime(ms);
}

// Scheduled next-run timestamps sit next to the snapshot's timezone row:
// render in that timezone when valid so the two rows agree, or append an
// explicit UTC offset to local time when no valid timezone is present.
function artifactScheduledTime(
  iso?: string,
  timeZone?: string,
): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  if (timeZone) {
    const inZone = formatDateTimeInZone(ms, timeZone);
    if (inZone) return inZone;
  }
  return `${formatLocalDateTime(ms)} ${formatLocalUtcOffset(ms)}`;
}

// Closed protocol sets are localized through the catalog; unknown protocol
// values pass through verbatim.
function artifactProtocolValue(
  group: 'kind' | 'storage' | 'source' | 'status',
  value: string,
  t: (key: string) => string,
): string {
  const key = `artifact.value.${group}.${value}`;
  const localized = t(key);
  return localized === key ? value : localized;
}

function metadataField(
  metadata: NonNullable<DaemonSessionArtifact['metadata']>,
  key: string,
  label: string,
  timestamp = false,
  timeZone?: string,
) {
  const value = metadata[key];
  if (value === undefined || value === null || value === '') return null;
  const text = String(value);
  return (
    <Field
      key={key}
      label={label}
      value={timestamp ? artifactScheduledTime(text, timeZone) : text}
      title={timestamp ? text : undefined}
    />
  );
}
