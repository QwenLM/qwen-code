import {
  ModelRefreshError,
  type ModelRefreshState,
} from './ModelRefreshControl';
import {
  forwardRef,
  memo,
  useImperativeHandle,
  useId,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  CSSProperties,
  ReactNode,
  RefObject,
  DragEvent as ReactDragEvent,
  ChangeEvent as ReactChangeEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { Tooltip as TooltipPrimitive } from 'radix-ui';
import { useOptionalComposerWorkspace } from '../hooks/useComposerWorkspace.js';
import { useSessionReferenceDrop } from '../hooks/useSessionReferenceDrop';
import { prefersReducedMotion } from '../hooks/usePrefersReducedMotion';
import type { CommandInfo } from '../adapters/types';
import type { AtMentionWorkspaceActions } from '../hooks/useAtMentionSources';
import { EXECUTION_APPROVAL_MODES } from '../utils/planMode';
import type { AttachmentPreviewRequest } from '../adapters/messageTypes';
import type { PromptImage } from '../adapters/promptTypes';
import type { UseDaemonFollowupSuggestionReturn } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionGroupPresetColor,
  DaemonWorkspaceGitStatus,
  ReasoningSelection,
} from '@qwen-code/sdk/daemon';
import type { CommandDisplayCategoryOrder } from '../utils/commandDisplay';
import type {
  SkillInfo,
  SlashArgumentCompleter,
} from '../completions/slashCompletion';
import { useI18n } from '../i18n';
import {
  ComposerReasoningControls,
  getReasoningRowLabel,
} from './ComposerReasoningControls';
import { useModelHoverCard } from './ModelHoverCard';
import { useComposerHover, useDesktopModelReveal } from './use-composer-hover';
import { useMobileEditingFocus } from './use-mobile-editing-focus';
import { useComposerEffort, type SelectionResult } from './use-composer-effort';
import type {
  DaemonReasoningControls,
  DaemonWorkflowMode,
  DaemonWorkflowModeStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useWebShellPortalRoot } from '../portalRoot';
import { useTheme } from '../themeContext';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerOptions,
} from '../model-picker';
import {
  isModelPickerOverlayEvent,
  ModelPickerContent,
  useModelPickerOverlays,
} from './ModelPickerContent';
import type { WebShellModelRouteHealth } from './model-health';
import {
  buildModelTriggerTooltip,
  ModelPickerHeaderBar,
  ModelTriggerButton,
  useModelHealthPickerState,
} from './ModelHealthBadge';
import {
  useWebShellCustomization,
  type WebShellComposerInput,
  type WebShellComposerTag,
  type WebShellComposerTagIconMap,
  type WebShellAtProvider,
  type WebShellBuiltinAtProvidersConfig,
} from '../customization';
import {
  useComposerCore,
  type ComposerSubmitMetadata,
  type ContinuationDraft,
  type EditorHandle,
  type SlashMenuState,
  getComposerTagDisplay,
  getComposerTagLabel,
  getComposerTagValue,
} from '../hooks/useComposerCore';
import type { PreparePastedImage } from '../hooks/pasted-image-uploads';
import { AtMentionPanel } from './AtMentionPanel';
import {
  useFileUpload,
  type FileUploadItem,
  type UseFileUploadOptions,
} from '../hooks/useFileUpload';
import { fileReferenceInsertText } from '../hooks/useAtMentionMenu';
import { AddMenu } from './composer/AddMenu';
import { TablePasteDialog } from './composer/TablePasteDialog';
import {
  DataFileHint,
  DropFileDetails,
  formatAttachmentSize,
} from './composer/DataFileHint';
import { ShellModeChip } from './composer/ShellModeChip';
import { HistorySearchPanel } from './composer/HistorySearchPanel';
import { PastedImageUploadStatus } from './composer/PastedImageUploadStatus';
import {
  DraftImagePreview,
  DraftImageThumbnail,
} from './ChatEditor-draft-image-preview';
import { ShellHistoryQuickStrip } from './composer/ShellHistoryQuickStrip';
import { computePrependSkillTransaction } from './composer/prependSkillInvocation';
import { cssUrlVar } from '../utils/cssUrlVar';
import { getShadowAwareActiveElement } from '../utils/dom';
import {
  POPOVER_MIN_HEIGHT,
  popoverVerticalBounds,
} from '../utils/popoverRoom';
import {
  isCoarsePointerDevice,
  MODEL_SHEET_QUERY,
} from '../hooks/useIsTouchComposer';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import {
  getComposerTagIconUrl,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
} from '../utils/composerTag';
import { isSafeImageSrc } from './messages/Markdown';
import { ModeIcon } from './ModeIcon';
import {
  ApprovalModeContent,
  ApprovalModeMeasurements,
} from './ChatEditor-approval-mode';
import { getWorkflowModeControlState } from './workflow-mode-control-state';
import { planSlashSectionRows } from '../utils/slashSectionPlan';
import { getModelDisplayName } from '../utils/modelDisplay';
import type { ComposerModelHint } from '../utils/composerModels';
import type { PromptLinkFillMarker } from '../utils/prompt-link-fill';
import { pastedTextTitle } from '../utils/largePaste';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { isPastedTable, type TablePaste } from '../utils/largePaste';
import { ContextUsagePopover } from './ContextUsagePopover';
import { ContextUsageRingButton } from './composer/ContextUsageRingButton';
import { isComposerCompressionHighWatermarkUsage } from './composer/composer-compression-strip-policy';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import { ModelChannel } from './ModelChannel';
import { useModelChannelsEnabled } from '../ModelChannelsEnabledContext';
import {
  aliasItems,
  isChannelAliasInput,
  useChannelAliasRevision,
} from './model-picker-alias';
import { channelKeyIf } from '../utils/model-channel';
import { usePreserveImeEscape } from '../hooks/usePreserveImeEscape';
import { useModelShortcuts } from './model-shortcuts';
import { ModelShortcutRow, ModelShortcutRows } from './ModelShortcuts';
import type { VoiceButtonHandle } from '../voice/VoiceButton';
import type {
  VoiceStatusRevision,
  VoiceWorkspaceTarget,
} from '../voice/voice-workspace-target';
import {
  GitBranchChipContent,
  GitBranchIndicator,
  gitBranchAriaLabel,
} from './GitBranchIndicator';
import {
  GitModePopover,
  type GitModePopoverDraft,
  type SessionGitIntent,
} from './GitModePopover';
import type { BranchPickerPreservedState } from './BranchPickerPopover';
import {
  type CollapsedComposerVoiceBridge,
  useCollapsedDictation,
} from './composer/CollapsedComposerBar';
import {
  ComposerVoiceControls,
  useComposerVoiceBridge,
} from './composer/ComposerVoiceControls';
import { useSimpleComposerPress } from './composer/useSimpleComposerPress';
import type { ComposerIntegrations } from './composer/composer-integrations';
import { WorkspaceIndicator } from './WorkspaceIndicator';
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  AtSignIcon,
  BlocksIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GitBranchIcon,
  PanelBottomCloseIcon,
  PlayIcon,
  SettingsIcon,
  Settings2Icon,
  FolderClosedIcon,
  HistoryIcon,
  KeyboardIcon,
  Maximize2Icon,
  LoaderCircleIcon,
  SlashIcon,
  TextCursorInputIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react';
import { FileTypeIcon } from './FileTypeIcon';
import { ComposerReplyQuotes } from './composer/ComposerReplyQuotes';
import type { ReplyQuote } from '../utils/reply-quote';
import { FileAttachmentContent } from './FileAttachmentContent';
import {
  WorkspaceSelector,
  type WorkspaceSelectorMenuItems,
  type WorkspaceSelectorOption,
} from './WorkspaceSelector';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from './ui/popover';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from './ui/drawer';
import { Button } from './ui/button';
import { Switch } from './ui/switch';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import {
  useMobileComposerTier,
  useRestoreMovedSessionControlFocus,
} from '../hooks/useMobileComposerTier';
import {
  filterToolbarDropdownItems,
  getToolbarItemVisibilityWithHysteresis,
  measureMobileLiveToolbarBudget,
  resolveMobileComposerRows,
  resolveToolbarModelLabel,
} from './toolbarDropdown';
import {
  ModelIcon,
  ToolbarDropdownRow,
  type DropdownItem,
  type ModelPickerContext,
} from './ToolbarDropdownRow';
import { ToolbarPopoverTooltip } from './ToolbarPopoverTooltip';
import styles from './ChatEditor.module.css';
import popoverStyles from './GitModePopover.module.css';

export type ComposerToolbarAction =
  | 'approvalMode'
  | 'plan'
  | 'workflowMode'
  | 'contextUsage'
  | 'gitBranch'
  | 'model'
  | 'commands'
  | 'files'
  | 'widthMode'
  | 'voice'
  | 'workspace'
  // Like Plan, addMenu is only shown when explicitly listed by the host.
  | 'addMenu';

// Dropped folders surface in `dataTransfer.files` as 0-byte Files; only the
// items API can tell them apart, and folder uploads are out of scope.
function collectDroppedFiles(dataTransfer: DataTransfer): File[] {
  const items = dataTransfer.items;
  if (!items || items.length === 0) {
    return Array.from(dataTransfer.files);
  }
  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== 'file') continue;
    if (item.webkitGetAsEntry?.()?.isDirectory) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

const TOUCH_DOUBLE_TAP_WINDOW_MS = 350;

const ACTIVE_TOOLBAR_ACTIONS = [
  'approvalMode',
  'plan',
  'workflowMode',
  'commands',
  'contextUsage',
  'gitBranch',
  'model',
  'widthMode',
  'voice',
  'workspace',
] as const satisfies readonly ComposerToolbarAction[];
const ACTIVE_TOOLBAR_ACTION_SET = new Set<ComposerToolbarAction>(
  ACTIVE_TOOLBAR_ACTIONS,
);

interface ChatEditorProps {
  onSubmit: (
    text: string,
    images?: import('../adapters/promptTypes').PromptImage[],
    files?: import('../adapters/promptTypes').PromptFile[],
    commitAccepted?: import('../hooks/useComposerCore').ComposerSubmitCommit,
    metadata?: ComposerSubmitMetadata,
  ) => boolean | void;
  onInputTextChange?: (text: string) => void;
  onPromptLinkFillMarkers?: (markers: readonly PromptLinkFillMarker[]) => void;
  onDraftReplaced?: () => void;
  onAttachmentsChange?: (hasAttachments: boolean) => void;
  btwEnabled?: boolean;
  onCycleMode?: () => void;
  cycleModeOnTab?: boolean;
  onToggleShortcuts?: () => void;
  onCancel?: () => void;
  continueAction?: { label: string; pending: boolean; onClick: () => void };
  isRunning?: boolean;
  isPreparing?: boolean;
  /** First Esc armed a cancel — the send button shows an "Esc to stop" hint. */
  cancelArmed?: boolean;
  disabled?: boolean;
  /** Keep the editor editable but reject every submit path. */
  submitDisabled?: boolean;
  placeholderText?: string;
  commands: CommandInfo[];
  reservedSlashCommandNames?: readonly string[];
  resolveSlashCommand?: (input: string) => boolean;
  skills?: SkillInfo[];
  onSkillsOpenChange?: (open: boolean) => void;
  skillsLoading?: boolean;
  skillsLoadError?: boolean;
  skillsLoaded?: boolean;
  slashCommandCategoryOrder?: CommandDisplayCategoryOrder;
  /** Completes arguments the static subcommand trees cannot (`/send`). */
  slashArgumentCompleter?: SlashArgumentCompleter;
  autoSubmitSlashCommands?: boolean;
  queuedMessages?: string[];
  onPopQueuedMessages?: () => boolean;
  onClearQueuedMessages?: () => boolean;
  currentMode?: string;
  availableModes?: readonly string[];
  planMode?: boolean;
  modeControlsDisabled?: boolean;
  planControlsDisabled?: boolean;
  onTogglePlan?: () => void;
  sessionWorkflowEnabled?: boolean;
  currentModel?: string;
  modelControlsDisabled?: boolean;
  gitBranch?: string;
  /** Service-owned Git control in the workspace row below the composer. */
  gitContextControl?: ReactNode;
  /** Whether the session is in a worktree (styles the git chip purple). */
  gitWorktree?: boolean;
  /** Git working directory for worktree sessions; targets git operations. */
  gitCwd?: string;
  /** Git mode intent for the empty-state composer chip (branch/worktree selection). */
  gitModeIntent?: SessionGitIntent;
  /** Callback when the user changes the git mode intent via the composer chip popover. */
  onGitModeIntentChange?: (intent: SessionGitIntent) => void;
  /** Shared open owner when an external host (e.g. mobile header) shares the workspace/git sheets. */
  activeContextMenu?: 'workspace' | 'git' | 'branch' | null;
  onActiveContextMenuChange?: (
    next:
      | ('workspace' | 'git' | 'branch' | null)
      | ((
          current: 'workspace' | 'git' | 'branch' | null,
        ) => 'workspace' | 'git' | 'branch' | null),
  ) => void;
  /** Shared unconfirmed Git mode draft across header/composer remounts. */
  gitModeDraft?: GitModePopoverDraft;
  onGitModeDraftChange?: (
    update: (current: GitModePopoverDraft) => GitModePopoverDraft,
  ) => void;
  /** Effective repository-relative worktree root directory (default `.qwen/worktrees`). */
  gitWorktreeRoot?: string;
  /** Enriched working-tree summary (dirty / ahead-behind / stash / operation). */
  gitStatus?: DaemonWorkspaceGitStatus;
  /** Opens the working-tree Changes dialog; makes the git chip clickable. */
  onOpenGitDiff?: () => void;
  /** Opens the commit dialog. */
  onOpenCommit?: () => void;
  /** Opens the worktree manager. */
  onOpenWorktrees?: () => void;
  /** Opens the commit history graph. */
  onOpenLog?: () => void;
  /** Opens the workspace pull requests dialog. */
  onOpenPrs?: () => void;
  /** "Create branch here" for the session's detached managed worktree. */
  onCreateWorktreeBranch?: (name: string) => Promise<void>;
  /** "Hand off" between the session's worktree and the local checkout. */
  onHandoff?: (to: 'local' | 'worktree') => Promise<void>;
  /** Workspace name shown in the pane composer's `workspace` toolbar chip. */
  workspaceName?: string;
  /** Full workspace cwd, used as the chip's tooltip. */
  workspaceTitle?: string;
  /**
   * Stable per-workspace accent color for the chip, so it stays distinguishable
   * from other panes' chips even when it collapses to an icon on a narrow split.
   */
  workspaceColor?: DaemonSessionGroupPresetColor;
  chatWidthMode?: '1000' | 'wide';
  showChatWidthToggle?: boolean;
  visibleToolbarActions?: readonly ComposerToolbarAction[];
  liveVoicePortalContainer?: HTMLElement | null;
  collapsedVoice?: CollapsedComposerVoiceBridge;
  /**
   * Where the composer's context chips (workspace selector, git branch) land.
   * `toolbar` (default) keeps both in the composer toolbar. `below` moves both
   * to the row directly under the composer box. `header` leaves the workspace
   * to the chat header, which shows it as a leading icon, and keeps git in the
   * toolbar.
   */
  contextChipPlacement?: 'toolbar' | 'below' | 'header' | 'external';
  mobileControlsRow?: boolean;
  welcomeComposer?: boolean;
  renderFirstTasks?: (editor: EditorHandle) => ReactNode;
  /** Current context-window occupancy for the `contextUsage` toolbar ring. */
  tokenCount?: number;
  contextWindow?: number;
  /** Keep Context Usage available before a restored session reports usage. */
  contextUsageAlwaysVisible?: boolean;
  /** Explicit observation state permits zero; omission keeps legacy inference. */
  contextUsageKnown?: boolean;
  /** Show the context-usage breakdown, exactly like typing /context. */
  onShowContextUsage?: () => void;
  onOpenContextUsage?: () => void;
  contextUsageControls?: ContextCompressionControls;
  modelRefresh?: ModelRefreshState;
  modelHealthById?: ReadonlyMap<string, WebShellModelRouteHealth>;
  /** Optional Welcome-draft policy provenance line appended to the model trigger tooltip. */
  modelPolicyHint?: string;
  onRefreshModelHealth?: () => void | Promise<void>;
  modelShortcutsKey?: string;
  modelRoutes?: ReadonlyMap<string, string>;
  modelPickerScope?: Pick<
    WebShellModelPickerContext,
    'sessionId' | 'workspaceId' | 'workspaceCwd' | 'daemonBaseUrl'
  >;
  availableModels?: ComposerModelHint[];
  onConnectModel?: () => void;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onSelectMode?: (mode: string) => void;
  onSelectModel?: (model: string) => SelectionResult;
  workflowMode?: DaemonWorkflowMode;
  workflowModeStatus?: DaemonWorkflowModeStatus;
  workflowModePending?: boolean;
  onWorkflowModeChange?: (requested: boolean) => void;
  reasoning?: DaemonReasoningControls;
  onSelectReasoningEffort?: (
    value: ReasoningSelection,
    source?: 'toggle',
  ) => SelectionResult;
  workspaces?: WorkspaceSelectorOption[];
  selectedWorkspaceCwd?: string;
  workspaceSelectionDisabled?: boolean;
  workspaceSelectorAlwaysVisible?: boolean;
  workspaceMenuItems?: WorkspaceSelectorMenuItems;
  onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
  /** Host-aware variant; see WorkspaceSelector. */
  onSelectHostedWorkspace?: (
    hostOrigin: string,
    workspaceCwd: string | undefined,
  ) => void;
  scratchWorkspaceSupported?: boolean;
  existingFolderWorkspaceSupported?: boolean;
  standaloneTargetSupported?: boolean;
  selectedStandaloneTarget?: boolean;
  onSelectStandaloneTarget?: () => void;
  workspaceMutationBusy?: boolean;
  onCreateScratchWorkspace?: () => void;
  onOpenExistingWorkspace?: () => void;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  /**
   * Stable scope for the add menu across a draft's first session allocation.
   * Omit to key the menu by the current session (the previous behavior).
   */
  addMenuScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  oneShotShellMode?: boolean;
  workspaceFeaturesEnabled?: boolean;
  fileReferenceActions?: AtMentionWorkspaceActions;
  fileUploadTarget?: UseFileUploadOptions & {
    createReference(path: string): WebShellComposerTag;
  };
  persistFileReferences?: boolean;
  attachmentsEnabled?: boolean;
  textAttachmentsEnabled?: boolean;
  onChatWidthModeChange?: (mode: '1000' | 'wide') => void;
  onFocusFooter?: () => boolean;
  /** Notifies the host when the composer's content-independent submit gate changes. */
  onSubmitBlockedChange?: (blocked: boolean) => void;
  dialogOpen?: boolean;
  followupState?: UseDaemonFollowupSuggestionReturn['followupState'];
  onAcceptFollowup?: UseDaemonFollowupSuggestionReturn['onAcceptFollowup'];
  onDismissFollowup?: UseDaemonFollowupSuggestionReturn['onDismissFollowup'];
  hasFollowupGroup?: boolean;
  onFollowupCursorChange?: (atEnd: boolean) => void;
  onShellModeChange?: (shellMode: boolean) => void;
  sessionId?: string;
  continuationDraft?: ContinuationDraft;
  sessionName?: string;
  composerInput?: WebShellComposerInput;
  composerInputVersion?: number;
  builtinAtProviders?: WebShellBuiltinAtProvidersConfig;
  atProviders?: readonly WebShellAtProvider[];
  composerTagIcons?: WebShellComposerTagIconMap;
  voiceTarget?: VoiceWorkspaceTarget;
  voiceStatusRevision?: VoiceStatusRevision;
  composerIntegrations?: ComposerIntegrations;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  onLocateReplyQuote?: (quote: ReplyQuote) => void;
  preparePastedImage?: PreparePastedImage;
  /** Click a pasted image in the composer to preview it in the right panel. */
  onImagePreview?: (src: string, alt?: string) => void;
  draftImagePreviewInComposer?: boolean;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  compactOverlays?: boolean;
  onCollapseComposer?: () => void;
}

const CHAT_EDITOR_THEME = {
  '&': {
    fontSize: 'var(--web-shell-text-base, 14px)',
    background: 'transparent',
    border: 'none',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    maxHeight: 'var(--chat-editor-input-max-height, 300px)',
    overflowX: 'hidden',
    overflowY: 'auto',
  },
  '.cm-content': {
    padding: '0',
    fontFamily: 'var(--font-sans, system-ui, sans-serif)',
    color: 'var(--chat-editor-text-primary, #e0e0e0)',
    caretColor: 'var(--chat-editor-accent-color, #4a9eff)',
    fontSize: 'var(--web-shell-text-base, 14px)',
    lineHeight: 'var(--web-shell-leading-body, 1.6)',
  },
  '.cm-line': {
    padding: '0',
  },
  '.cm-placeholder': {
    color: 'var(--chat-editor-text-dimmed, #666)',
  },
  '.cm-followup-ghost': {
    color: 'var(--chat-editor-text-dimmed, #666)',
    opacity: '0.72',
    cursor: 'pointer',
    userSelect: 'none',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--chat-editor-selection-bg) !important',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'var(--chat-editor-selection-bg) !important',
  },
  '&.cm-focused .cm-content ::selection': {
    backgroundColor: 'var(--chat-editor-selection-bg)',
    color: 'var(--chat-editor-selection-color)',
  },
  '.cm-content ::selection': {
    backgroundColor: 'var(--chat-editor-selection-bg)',
    color: 'var(--chat-editor-selection-color)',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--chat-editor-accent-color, #4a9eff)',
    borderLeftWidth: '2px',
  },
};

function TopComposerTag({
  tag,
  content,
  tooltip,
  onActivate,
  onRemove,
}: {
  tag: WebShellComposerTag;
  content: ReactNode;
  tooltip: ReactNode | null | undefined;
  onActivate?: (anchorRect: DOMRectReadOnly) => void;
  onRemove?: () => void;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const portalRoot = useWebShellPortalRoot();
  const { t } = useI18n();
  const hasTooltip = tooltip !== undefined && tooltip !== null;
  const tagContent = (
    <span
      className={styles.tagContent}
      data-web-shell-composer-tag-trigger
      role={onActivate ? 'button' : undefined}
      tabIndex={onActivate || hasTooltip ? 0 : undefined}
      onClick={(event) => {
        if (!onActivate) return;
        event.stopPropagation();
        onActivate(
          anchorRef.current?.getBoundingClientRect() ??
            event.currentTarget.getBoundingClientRect(),
        );
      }}
      onKeyDown={(event) => {
        if (!onActivate) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onActivate(
          anchorRef.current?.getBoundingClientRect() ??
            event.currentTarget.getBoundingClientRect(),
        );
      }}
    >
      {content}
    </span>
  );
  const tagElement = (
    <span
      ref={anchorRef}
      className={`${styles.tag}${isPreviewableFileComposerTag(tag) ? ` ${styles.fileTag}` : ''}`}
      data-web-shell-composer-tag
    >
      {hasTooltip ? (
        <TooltipPrimitive.Trigger asChild>
          {tagContent}
        </TooltipPrimitive.Trigger>
      ) : (
        tagContent
      )}
      {onRemove && (
        <button
          type="button"
          className={styles.tagRemove}
          aria-label={t('composer.removeTag', {
            name: getComposerTagDisplay(tag),
          })}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.stopPropagation();
              return;
            }
            if (event.key !== 'Backspace' && event.key !== 'Delete') return;
            event.preventDefault();
            event.stopPropagation();
            onRemove();
          }}
        >
          ×
        </button>
      )}
    </span>
  );

  if (!hasTooltip) return tagElement;

  return (
    <TooltipPrimitive.Root disableHoverableContent={false}>
      {tagElement}
      <TooltipPrimitive.Portal container={portalRoot ?? undefined}>
        <TooltipPrimitive.Content
          className={styles.tagTooltip}
          data-web-shell-composer-tag-tooltip
          sideOffset={6}
          collisionPadding={8}
          avoidCollisions
        >
          {tooltip}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

function SendIcon() {
  return (
    <svg
      className={styles.sendIcon}
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M10 15.5v-11M5.5 9 10 4.5 14.5 9"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function StopIcon() {
  return <span className={styles.stopIcon} aria-hidden="true" />;
}

function LoadingIcon() {
  return <span className={styles.loadingIcon} aria-hidden="true" />;
}

function attachComposerGlow(glowRootEl: HTMLElement, inputEl: HTMLElement) {
  let glowRaf: number | undefined;
  let pulseRaf: number | undefined;
  let pulseDecayTimer: number | undefined;
  let typingTimer: number | undefined;
  let glowCurrent = 0;
  let pulseCurrent = 0;

  const apply = (on: number, pulse: number) => {
    glowRootEl.style.setProperty('--dac-glow-on', on.toFixed(4));
    glowRootEl.style.setProperty('--dac-glow-pulse', pulse.toFixed(4));
  };

  const animateGlow = (target: number) => {
    if (glowRaf !== undefined) window.cancelAnimationFrame(glowRaf);
    const start = glowCurrent;
    const diff = target - start;
    if (Math.abs(diff) < 0.001 || prefersReducedMotion()) {
      glowCurrent = target;
      apply(target, pulseCurrent);
      return;
    }
    const t0 = performance.now();
    const tick = (now: number) => {
      const t = Math.min((now - t0) / 220, 1);
      glowCurrent = start + diff * (1 - (1 - t) ** 2);
      apply(glowCurrent, pulseCurrent);
      glowRaf = t < 1 ? window.requestAnimationFrame(tick) : undefined;
    };
    glowRaf = window.requestAnimationFrame(tick);
  };

  const animatePulseDecay = () => {
    if (pulseRaf !== undefined) window.cancelAnimationFrame(pulseRaf);
    if (prefersReducedMotion()) {
      pulseCurrent = 0;
      apply(glowCurrent, 0);
      return;
    }
    const start = pulseCurrent;
    const t0 = performance.now();
    const tick = (now: number) => {
      const t = Math.min((now - t0) / 300, 1);
      pulseCurrent = start * (1 - t);
      apply(glowCurrent, pulseCurrent);
      pulseRaf = t < 1 ? window.requestAnimationFrame(tick) : undefined;
    };
    pulseRaf = window.requestAnimationFrame(tick);
  };

  const setTyping = (on: boolean) => {
    if (on) glowRootEl.setAttribute('data-dac-typing', '');
    else glowRootEl.removeAttribute('data-dac-typing');
  };

  const onFocus = () => animateGlow(1);
  const onBlur = () => {
    animateGlow(0);
    setTyping(false);
    if (typingTimer !== undefined) window.clearTimeout(typingTimer);
  };
  const onKeydown = () => {
    if (pulseRaf !== undefined) window.cancelAnimationFrame(pulseRaf);
    if (pulseDecayTimer !== undefined) window.clearTimeout(pulseDecayTimer);
    pulseCurrent = 1;
    apply(glowCurrent, 1);
    pulseDecayTimer = window.setTimeout(animatePulseDecay, 100);
    setTyping(true);
    if (typingTimer !== undefined) window.clearTimeout(typingTimer);
    typingTimer = window.setTimeout(() => setTyping(false), 650);
  };

  inputEl.addEventListener('focus', onFocus);
  inputEl.addEventListener('blur', onBlur);
  inputEl.addEventListener('keydown', onKeydown);
  if (document.activeElement === inputEl) animateGlow(1);

  return () => {
    if (glowRaf !== undefined) window.cancelAnimationFrame(glowRaf);
    if (pulseRaf !== undefined) window.cancelAnimationFrame(pulseRaf);
    if (pulseDecayTimer !== undefined) window.clearTimeout(pulseDecayTimer);
    if (typingTimer !== undefined) window.clearTimeout(typingTimer);
    inputEl.removeEventListener('focus', onFocus);
    inputEl.removeEventListener('blur', onBlur);
    inputEl.removeEventListener('keydown', onKeydown);
    apply(0, 0);
    setTyping(false);
  };
}

function WidthModeIcon({ mode }: { mode: '1000' | 'wide' }) {
  if (mode === 'wide') {
    return (
      <svg viewBox="0 0 1024 1024" aria-hidden="true">
        <path
          d="M550.012 486.537a8.16 8.16 0 0 1 8.17-8.17h305.36l-111.88-111.89c-3.19-3.19-3.19-8.4 0-11.59l25.08-25.08c3.19-3.19 8.4-3.19 11.59 0l168.61 168.6c3.19 3.19 3.19 8.4 0 11.59l-164.47 168.67c-3.19 3.19-8.4 3.19-11.59 0l-25.61-25.61c-3.19-3.19-3.19-8.4 0-11.59l106.58-110.78-303.62 0.11c-4.52 0-8.23-3.71-8.23-8.23v-36.03z"
          fill="currentColor"
          transform="translate(-483.41 0)"
        />
        <path
          d="M473.532 524.327a8.16 8.16 0 0 1-8.17 8.17h-305.36l111.88 111.88c3.19 3.19 3.19 8.4 0 11.59l-25.09 25.09c-3.19 3.19-8.4 3.19-11.59 0l-168.6-168.61c-3.19-3.19-3.19-8.4 0-11.59l164.47-168.67c3.19-3.19 8.4-3.19 11.59 0l25.61 25.61c3.19 3.19 3.19 8.4 0 11.59l-106.59 110.78 303.62-0.11c4.52 0 8.23 3.71 8.23 8.23v36.04z"
          fill="currentColor"
          transform="translate(483.41 0)"
        />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 1024 1024" aria-hidden="true">
      <path
        d="M473.532 524.327a8.16 8.16 0 0 1-8.17 8.17h-305.36l111.88 111.88c3.19 3.19 3.19 8.4 0 11.59l-25.09 25.09c-3.19 3.19-8.4 3.19-11.59 0l-168.6-168.61c-3.19-3.19-3.19-8.4 0-11.59l164.47-168.67c3.19-3.19 8.4-3.19 11.59 0l25.61 25.61c3.19 3.19 3.19 8.4 0 11.59l-106.59 110.78 303.62-0.11c4.52 0 8.23 3.71 8.23 8.23v36.04zM550.012 486.537a8.16 8.16 0 0 1 8.17-8.17h305.36l-111.88-111.89c-3.19-3.19-3.19-8.4 0-11.59l25.08-25.08c3.19-3.19 8.4-3.19 11.59 0l168.61 168.6c3.19 3.19 3.19 8.4 0 11.59l-164.47 168.67c-3.19 3.19-8.4 3.19-11.59 0l-25.61-25.61c-3.19-3.19-3.19-8.4 0-11.59l106.58-110.78-303.62 0.11c-4.52 0-8.23-3.71-8.23-8.23v-36.03z"
        fill="currentColor"
      />
    </svg>
  );
}

function getModeLabel(modeId: string, t: (key: string) => string): string {
  const labels: Record<string, string> = {
    plan: t('mode.label.plan'),
    default: t('mode.label.default'),
    'auto-edit': t('mode.label.auto-edit'),
    auto: t('mode.label.auto'),
    yolo: t('mode.label.yolo'),
  };
  return labels[modeId] ?? modeId;
}

function getModeListLabel(modeId: string, t: (key: string) => string): string {
  const labels: Record<string, string> = {
    plan: t('mode.listLabel.plan'),
    default: t('mode.listLabel.default'),
    'auto-edit': t('mode.listLabel.auto-edit'),
    auto: t('mode.listLabel.auto'),
    yolo: t('mode.listLabel.yolo'),
  };
  return labels[modeId] ?? getModeLabel(modeId, t);
}

function ToolbarPopover({
  open,
  items,
  activeId,
  onOpenChange,
  onSelect,
  trigger,
  tooltip,
  modelRefresh,
  modelHealthById,
  onConnectModel,
  recentChoices,
  reasoningControls,
  currentReasoning,
  effortBusy = false,
  onSelectEffort,
  compact = false,
  modePopover = false,
  onSelectCloseAutoFocus,
  itemTooltipMount,
  modelPicker,
  pickerContext,
  hover,
}: {
  hover?: ReturnType<typeof useComposerHover>['hover']['model'];
  open: boolean;
  items: DropdownItem[];
  activeId: string;
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string, source?: 'sheet') => void;
  trigger: ReactNode;
  tooltip?: ReactNode;
  modelRefresh?: ModelRefreshState;
  modelHealthById?: ReadonlyMap<string, WebShellModelRouteHealth>;
  onConnectModel?: () => void;
  recentChoices?: ReactNode;
  reasoningControls?: ReactNode;
  currentReasoning?: DaemonReasoningControls;
  effortBusy?: boolean;
  onSelectEffort?: (
    modelId: string,
    value: ReasoningSelection,
  ) => SelectionResult;
  compact?: boolean;
  modePopover?: boolean;
  onSelectCloseAutoFocus?: () => void;
  itemTooltipMount?: WebShellUnavailableModelTooltipMount;
  modelPicker?: WebShellModelPickerOptions;
  pickerContext?: ModelPickerContext;
}) {
  const { t, language, isRtl } = useI18n();
  const channelsOn = useChannelAliasRevision();
  const [searchQuery, setSearchQuery] = useState('');
  usePreserveImeEscape(open);
  // Touch and narrow viewports open toolbar pickers (model and approval mode)
  // as bottom sheets instead of anchored popovers.
  const mobileSheet = useIsLargeScreen(MODEL_SHEET_QUERY);
  const [collisionBoundary, setCollisionBoundary] =
    useState<HTMLElement | null>(null);
  const selectionRef = useRef(false);
  const handoffRef = useRef(false);
  const escapeRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const sheetBodyRef = useRef<HTMLDivElement>(null);
  const sheetFooterRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [popoverElement, setPopoverElement] = useState<HTMLDivElement | null>(
    null,
  );
  useLayoutEffect(() => {
    if (!open || mobileSheet) return;
    selectionRef.current = handoffRef.current = escapeRef.current = false;
    setCollisionBoundary(
      triggerRef.current?.closest<HTMLElement>('[data-web-shell-root]') ?? null,
    );
  }, [open, mobileSheet]);
  const searchable = Boolean(pickerContext) && items.length > 8;
  const hoverEnabled = !mobileSheet && open && Boolean(pickerContext);
  const scopeKey = JSON.stringify([
    pickerContext?.sessionId,
    pickerContext?.workspaceId,
    pickerContext?.workspaceCwd,
    pickerContext?.daemonBaseUrl,
  ]);
  const hasPickerContent = Boolean(
    modelPicker?.mountHeader ||
      modelPicker?.displayContentByModelId ||
      modelPicker?.mountItemDetails,
  );
  const overlayRoot = useModelPickerOverlays(hasPickerContent && open);
  const manageModels = modelPicker?.onManageModels;
  const isHostOverlayEvent = (event: Event) =>
    isModelPickerOverlayEvent(overlayRoot, event);
  const hasRichItems =
    !pickerContext && items.some((item) => item.description || item.icon);
  const searchableItems = searchable ? aliasItems(items, channelsOn) : items;
  const filteredItems = searchable
    ? filterToolbarDropdownItems(searchableItems, searchQuery)
    : items;
  const { sortMode, hasModelHealth, visibleItems, hoverItems, toggleSortMode } =
    useModelHealthPickerState(
      items,
      filteredItems,
      open ? modelHealthById : undefined,
      language,
      hoverEnabled,
    );
  const touchSizing = mobileSheet && isCoarsePointerDevice();
  const hoverCard = useModelHoverCard({
    hoverEnabled,
    visibleItems: hoverItems,
    activeId,
    currentReasoning,
    effortBusy,
    modelPicker,
    pickerContext,
    overlayRoot,
    scopeKey,
    popoverElement,
    collisionBoundary,
    isRtl,
    onSelectEffort,
    popoverHoverContent: hover?.content,
  });
  useDesktopModelReveal(popoverElement, hoverEnabled);

  useEffect(() => {
    if (!open || !searchable) setSearchQuery('');
  }, [open, searchable]);

  useEffect(() => {
    if (!mobileSheet || !open) return;
    // Keep the software keyboard closed when the drawer mounts.
    queueMicrotask(() => sheetBodyRef.current?.focus());
  }, [mobileSheet, open]);

  const hasCheckItems = hasRichItems || Boolean(pickerContext);
  const pickerHeader = pickerContext && modelPicker?.mountHeader && (
    <ModelPickerContent
      key={scopeKey}
      mount={modelPicker.mountHeader}
      context={pickerContext}
      overlayRoot={overlayRoot}
      revision={modelPicker}
      className={`${styles.modelPickerContent} shrink-0`}
    />
  );
  const positioned = useRef(false);
  useLayoutEffect(() => {
    if (!open || !mobileSheet) positioned.current = false;
  }, [open, mobileSheet]);
  const renderDropdownItem = (item: DropdownItem, previous?: DropdownItem) => {
    const rowReasoning =
      !pickerContext || item.disabled
        ? undefined
        : item.id === activeId
          ? currentReasoning
          : item.reasoningPreview;
    const reasoningLabel = rowReasoning
      ? getReasoningRowLabel(rowReasoning, t)
      : undefined;
    return (
      <ModelShortcutRow
        key={JSON.stringify([scopeKey, item.id])}
        item={item}
        previous={previous}
        mobile={touchSizing}
      >
        <ToolbarDropdownRow
          item={item}
          activeId={activeId}
          hasRichItems={hasRichItems}
          hasCheckItems={hasCheckItems}
          onSelect={(id) => {
            selectionRef.current = true;
            hoverCard.dismissHoverCard();
            if (mobileSheet && !modePopover) {
              setSearchQuery('');
              sheetFooterRef.current?.focus();
              onSelect(id, 'sheet');
              return;
            }
            onSelect(id);
          }}
          itemTooltipMount={itemTooltipMount}
          itemTooltipSide={mobileSheet ? 'top' : undefined}
          modelPicker={modelPicker}
          pickerContext={pickerContext}
          overlayRoot={overlayRoot}
          hoverCardManaged={Boolean(
            !mobileSheet && modelPicker?.mountItemDetails,
          )}
          reasoningLabel={reasoningLabel}
          mobileSheet={mobileSheet}
          health={modelHealthById?.get(item.id)}
          language={language}
          {...hoverCard.rowHoverProps}
        />
      </ModelShortcutRow>
    );
  };
  const dropdownItems = (
    <div
      ref={(list) => {
        if (!list || !open || !mobileSheet || modePopover || positioned.current)
          return;
        const row = list.querySelector<HTMLElement>(
          '[data-model-id][aria-pressed="true"]',
        );
        if (!row || searchQuery) return;
        // The drawer portal and its rows can mount separately. Position once per opening.
        positioned.current = true;
        const bounds = list.getBoundingClientRect();
        const selected = row.getBoundingClientRect();
        if (selected.top < bounds.top || selected.bottom > bounds.bottom) {
          list.scrollTop +=
            selected.top -
            bounds.top -
            (list.clientHeight - selected.height) / 2;
        }
      }}
      className={`${styles.dropdownList} ${hasRichItems ? styles.dropdownRich : pickerContext ? styles.dropdownCheck : ''}`}
      data-desktop-model-list={pickerContext && !mobileSheet ? '' : undefined}
      onScroll={hoverEnabled ? hoverCard.handleListScroll : undefined}
    >
      {modelRefresh?.refresh && modelRefresh.error && (
        <div className="flex shrink-0 items-center gap-2 px-2 [overflow-wrap:anywhere]">
          <ModelRefreshError state={modelRefresh} />
          <Button
            size="sm"
            variant="outline"
            data-web-shell-model-sheet-retry={mobileSheet ? '' : undefined}
            onClick={() => void modelRefresh.refresh?.()}
          >
            {t('common.retry')}
          </Button>
        </div>
      )}
      {mobileSheet && pickerHeader}
      <ModelShortcutRows
        items={visibleItems}
        recentChoices={
          searchQuery || sortMode === 'health' ? undefined : recentChoices
        }
        pickerContext={Boolean(pickerContext)}
        renderItem={renderDropdownItem}
      />
      {visibleItems.length === 0 &&
        pickerContext &&
        (onConnectModel && !searchQuery ? (
          <Button
            type="button"
            variant="ghost"
            className="w-full"
            onClick={() => {
              onOpenChange(false);
              onConnectModel();
            }}
          >
            {t('auth.connectModel')}
          </Button>
        ) : (
          <div className={styles.dropdownEmpty} role="status">
            {searchQuery
              ? t('model.noMatch', { query: searchQuery })
              : t('model.none')}
          </div>
        ))}
    </div>
  );
  // iOS zooms the page when a focused field is under 16px. The sheet also
  // opens on landscape tablets, which still match the Input's md: shrink to
  // text-sm, so the touch field holds text-base at every breakpoint. The
  // sheet doubles as the popover in narrow desktop windows, where a mouse
  // wants the compact field and its spell-check, so gate on the pointer too.
  const touchSearchField = touchSizing;
  const list = (
    <>
      {!mobileSheet && pickerHeader}
      <ModelPickerHeaderBar
        searchable={searchable}
        searchInputRef={searchInputRef}
        searchQuery={searchQuery}
        searchPlaceholder={t('model.search')}
        touchSearchField={touchSearchField}
        onSearchChange={setSearchQuery}
        hasModelHealth={hasModelHealth}
        sortMode={sortMode}
        touchSizing={touchSizing}
        language={language}
        onToggleSort={toggleSortMode}
      />
      {dropdownItems}
      {pickerContext && manageModels && (
        <div className="-mx-2 mt-1 shrink-0 border-t px-2 pt-1">
          <Button
            type="button"
            variant="ghost"
            className="w-full justify-start gap-2 px-2 text-xs font-normal text-muted-foreground pointer-coarse:min-h-11"
            onClick={() => {
              handoffRef.current = true;
              hoverCard.dismissHoverCard();
              onOpenChange(false);
              manageModels(pickerContext);
            }}
          >
            <SettingsIcon className="size-3.5" aria-hidden="true" />
            {t('model.manage')}
          </Button>
        </div>
      )}
    </>
  );

  if (mobileSheet) {
    return (
      <Drawer
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen) selectionRef.current = handoffRef.current = false;
          onOpenChange(nextOpen);
        }}
        shouldScaleBackground={false}
      >
        <DrawerTrigger ref={triggerRef} asChild>
          {trigger}
        </DrawerTrigger>
        <DrawerContent
          aria-describedby={undefined}
          data-web-shell-model-sheet={modePopover ? undefined : ''}
          data-web-shell-mode-sheet={modePopover ? '' : undefined}
          // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
          // so native vertical touch scrolling works inside the sheet on iOS/Android.
          style={{ touchAction: 'pan-y' }}
          className="max-h-[min(85dvh,calc(100dvh-var(--web-shell-visual-viewport-inset-bottom,0px)-16px))]! pb-[max(1rem,env(safe-area-inset-bottom))]"
          onClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (handoffRef.current) {
              handoffRef.current = false;
              return;
            }
            if (modePopover && selectionRef.current) {
              selectionRef.current = false;
              onSelectCloseAutoFocus?.();
              return;
            }
            selectionRef.current = false;
            triggerRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (isChannelAliasInput(event) || isHostOverlayEvent(event)) {
              event.preventDefault();
            }
          }}
          onPointerDownOutside={(event) => {
            if (isHostOverlayEvent(event.detail.originalEvent)) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (isHostOverlayEvent(event.detail.originalEvent)) {
              event.preventDefault();
            }
          }}
        >
          <DrawerTitle className="sr-only">
            {modePopover ? t('status.mode') : t('model.select')}
          </DrawerTitle>
          <div
            ref={sheetBodyRef}
            tabIndex={-1}
            className={`flex min-h-0 flex-col overflow-clip px-3 outline-none ${modePopover ? '' : 'pt-2'}`}
            data-web-shell-model-sheet-list={modePopover ? undefined : ''}
            data-vaul-no-drag
          >
            {list}
          </div>
          <div
            ref={sheetFooterRef}
            tabIndex={-1}
            className="shrink-0 outline-none"
            data-web-shell-model-sheet-footer={modePopover ? undefined : ''}
          >
            {reasoningControls && (
              <div className={styles.sheetSectionRow} data-vaul-no-drag>
                {reasoningControls}
              </div>
            )}
            <div className="px-3 pt-2">
              <Button
                className="w-full"
                data-web-shell-model-sheet-done={modePopover ? undefined : ''}
                data-web-shell-mode-sheet-done={modePopover ? '' : undefined}
                onClick={() => onOpenChange(false)}
              >
                {t('common.done')}
              </Button>
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {tooltip ? (
        <ToolbarPopoverTooltip open={open} content={tooltip}>
          <PopoverTrigger ref={triggerRef} asChild>
            {trigger}
          </PopoverTrigger>
        </ToolbarPopoverTooltip>
      ) : (
        <PopoverTrigger ref={triggerRef} asChild>
          {trigger}
        </PopoverTrigger>
      )}
      <PopoverContent
        ref={setPopoverElement}
        side="top"
        align="start"
        collisionPadding={8}
        collisionBoundary={collisionBoundary ?? undefined}
        data-web-shell-toolbar-popover
        data-web-shell-compact-overlay={compact ? '' : undefined}
        data-web-shell-model-picker={pickerContext ? '' : undefined}
        aria-label={pickerContext ? t('model.select') : undefined}
        data-web-shell-mode-popover={modePopover ? '' : undefined}
        onClick={(event) => event.stopPropagation()}
        onPointerMove={hoverCard.popoverPointerProps.onPointerMove}
        onPointerEnter={() => {
          hover?.content.onPointerEnter?.();
          hoverCard.popoverPointerProps.onPointerEnter?.();
        }}
        onPointerLeave={() => {
          hover?.content.onPointerLeave?.();
          hoverCard.popoverPointerProps.onPointerLeave?.();
        }}
        onPointerDownCapture={hover?.content.onPointerDownCapture}
        onFocusCapture={hover?.content.onFocusCapture}
        onEscapeKeyDown={(event) => {
          if (isChannelAliasInput(event)) {
            event.preventDefault();
            return;
          }
          if (isHostOverlayEvent(event) || hoverCard.handleEscapeKeyDown()) {
            event.preventDefault();
          } else {
            escapeRef.current = true;
          }
        }}
        onOpenAutoFocus={(event) => {
          if (!pickerContext) return;
          event.preventDefault();
          if (!hover?.active)
            (searchInputRef.current ?? (event.target as HTMLElement)).focus();
        }}
        onPointerDownOutside={(event) => {
          if (isHostOverlayEvent(event.detail.originalEvent)) {
            event.preventDefault();
            return;
          }
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (target.closest('[data-web-shell-toolbar-popover-trigger]')) {
            handoffRef.current = true;
          }
          if (
            target.closest(
              '[data-web-shell-unavailable-model-tooltip], [data-web-shell-model-hover-card]',
            )
          ) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isHostOverlayEvent(event.detail.originalEvent)) {
            event.preventDefault();
            return;
          }
          const target = event.target;
          if (
            target instanceof Element &&
            target.closest(
              '[data-web-shell-unavailable-model-tooltip], [data-web-shell-model-hover-card]',
            )
          ) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) => {
          if (hover?.passiveClose(event)) return;
          if (handoffRef.current) {
            event.preventDefault();
            handoffRef.current = false;
            escapeRef.current = false;
            return;
          }
          if (
            document.activeElement instanceof HTMLElement &&
            document.activeElement.closest('[data-web-shell-toolbar-popover]')
          ) {
            event.preventDefault();
            selectionRef.current = false;
            if (escapeRef.current) triggerRef.current?.focus();
            escapeRef.current = false;
            return;
          }
          if (!selectionRef.current) {
            escapeRef.current = false;
            return;
          }
          event.preventDefault();
          selectionRef.current = false;
          if (
            !(document.activeElement instanceof HTMLElement) ||
            document.activeElement === document.body ||
            document.activeElement === document.documentElement
          ) {
            triggerRef.current?.focus();
          }
          escapeRef.current = false;
        }}
      >
        {list}
        {hoverCard.hoverCard}
      </PopoverContent>
    </Popover>
  );
}

function resolveSlashItemDisplay(
  item: SlashMenuState['items'][number],
  menuKind: SlashMenuState['kind'],
  commandsByName: ReadonlyMap<string, CommandInfo>,
  skillsByName: ReadonlyMap<string, SkillInfo>,
): {
  menuLabel: string;
  detailLabel: string;
  extensionName?: string;
} {
  if (menuKind === 'subcommand' && item.type !== 'skill') {
    return {
      menuLabel: item.label,
      detailLabel: item.label,
    };
  }
  const name = item.type === 'skill' ? item.label : item.id;
  const isSkill = item.type === 'skill' || item.category === 'skill';
  const skill = isSkill ? skillsByName.get(name) : undefined;
  const rawExtensionName =
    skill?.extensionName ??
    (isSkill &&
    commandsByName.get(name)?.source === 'plugin-command' &&
    name.includes(':')
      ? name.slice(0, name.indexOf(':'))
      : undefined);
  const extensionName = rawExtensionName?.trim() || undefined;
  const prefix = extensionName ? `${extensionName}:` : undefined;

  let detailLabel = isSkill ? name : item.label;
  if (
    prefix &&
    detailLabel.startsWith(prefix) &&
    detailLabel.length > prefix.length
  ) {
    detailLabel = detailLabel.slice(prefix.length);
  }

  let menuLabel = item.label;
  if (prefix) {
    if (
      menuLabel.startsWith(`/${prefix}`) &&
      menuLabel.length > prefix.length + 1
    ) {
      menuLabel = `/${menuLabel.slice(prefix.length + 1)}`;
    } else if (
      menuLabel.startsWith(prefix) &&
      menuLabel.length > prefix.length
    ) {
      menuLabel = menuLabel.slice(prefix.length);
    }
  }

  return { menuLabel, detailLabel, extensionName };
}

function SlashCommandPanel({
  menu,
  commands,
  skills,
  loading,
  loadError,
  anchorRef,
  panelRef,
  detailRef,
  compact,
  mobile,
  onPanelInteractStart,
  onPanelInteractEnd,
  onClose,
  onSelect,
  onAccept,
}: {
  menu: SlashMenuState;
  commands: CommandInfo[];
  skills: SkillInfo[];
  loading?: boolean;
  loadError?: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  detailRef: RefObject<HTMLDivElement | null>;
  compact?: boolean;
  mobile?: boolean;
  onPanelInteractStart?: () => void;
  onPanelInteractEnd?: () => void;
  onClose: () => void;
  onSelect: (index: number) => boolean;
  onAccept: (index?: number) => boolean;
}) {
  const { t } = useI18n();
  const stacked = Boolean(compact || mobile);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const hoverAnchorRef = useRef<HTMLButtonElement>(null);
  const [collisionBoundary, setCollisionBoundary] =
    useState<HTMLElement | null>(null);
  const [viewportMaxHeight, setViewportMaxHeight] = useState<
    number | undefined
  >(undefined);
  const [mobileOverlap, setMobileOverlap] = useState(0);
  const [hoverDetail, setHoverDetail] = useState<{
    label: string;
    extensionName?: string;
    detail?: string;
    side: 'top' | 'right' | 'bottom' | 'left';
  } | null>(null);
  const skillsByName = useMemo(() => {
    const map = new Map<string, SkillInfo>();
    for (const skill of skills) {
      if (!map.has(skill.name)) map.set(skill.name, skill);
    }
    return map;
  }, [skills]);
  const commandsByName = useMemo(() => {
    const map = new Map<string, CommandInfo>();
    for (const command of commands) {
      if (!map.has(command.name)) map.set(command.name, command);
    }
    return map;
  }, [commands]);

  useEffect(() => {
    const item = itemRefs.current[menu.selectedIndex];
    if (!item) return;
    if (mobile) {
      const list = listRef.current;
      if (!list || list.clientHeight === 0) return;
      const listRect = list.getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      if (itemRect.top < listRect.top) {
        list.scrollTop += itemRect.top - listRect.top;
      } else if (itemRect.bottom > listRect.bottom) {
        list.scrollTop += itemRect.bottom - listRect.bottom;
      }
      return;
    }
    item.scrollIntoView({
      block: 'nearest',
    });
  }, [menu.items, menu.selectedIndex, mobile]);

  // Opening the card and refreshing it after a rebuild must agree on what there
  // is to show. `side` is excluded: it comes from row geometry at hover time.
  const hoverPayload = useCallback(
    (item: SlashMenuState['items'][number] | undefined) => {
      if (!item) return null;
      const display = resolveSlashItemDisplay(
        item,
        menu.kind,
        commandsByName,
        skillsByName,
      );
      const detail = item.detail?.trim() ? item.detail : undefined;
      if (!detail && !display.extensionName) return null;
      return {
        label: display.detailLabel,
        extensionName: display.extensionName,
        detail,
      };
    },
    [menu.kind, commandsByName, skillsByName],
  );

  // A rebuild is not the pointer leaving: keep the card while its row survives,
  // with its payload re-derived so it cannot show pre-rebuild text.
  useEffect(() => {
    const payload = hoverPayload(
      menu.items[itemRefs.current.indexOf(hoverAnchorRef.current)],
    );
    setHoverDetail((current) => {
      if (!payload || stacked) return null;
      return current ? { ...current, ...payload } : current;
    });
  }, [menu.items, hoverPayload, stacked]);

  useLayoutEffect(() => {
    setCollisionBoundary(
      anchorRef.current?.closest<HTMLElement>('[data-web-shell-root]') ?? null,
    );
  }, [anchorRef]);

  const updateViewportMaxHeight = useCallback(() => {
    if (!mobile) {
      setViewportMaxHeight(undefined);
      return;
    }
    const anchor = anchorRef.current;
    const vv = window.visualViewport;
    if (!anchor || !vv) {
      setViewportMaxHeight(undefined);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.height === 0 && rect.top === 0) {
      setViewportMaxHeight(undefined);
      return;
    }
    // The editing-keys row sits between the composer's top edge and the
    // textarea and is unreachable while the menu is open (any tap outside
    // the panel closes it), so the panel covers that row instead of leaving
    // it as dead space above the input.
    const textarea = anchor.querySelector<HTMLElement>(
      'textarea[data-web-shell-composer-editor]',
    );
    const overlap = textarea
      ? Math.max(0, textarea.getBoundingClientRect().top - rect.top - 4)
      : 0;
    setMobileOverlap((prev) => (prev === overlap ? prev : overlap));
    // On iOS Safari the virtual keyboard overlays the layout viewport and
    // shifts visualViewport.offsetTop; cap the menu to the visible room
    // above its own bottom edge so the top Skills rows stay on screen.
    const visibleAbove = rect.top + overlap - Math.max(0, vv.offsetTop);
    const next = Math.max(POPOVER_MIN_HEIGHT, Math.floor(visibleAbove - 4));
    setViewportMaxHeight((prev) => (prev === next ? prev : next));
  }, [anchorRef, mobile]);

  useLayoutEffect(() => {
    if (!mobile) {
      setViewportMaxHeight(undefined);
      return;
    }
    if (anchorRef.current) {
      updateViewportMaxHeight();
    }
  }, [anchorRef, mobile, updateViewportMaxHeight]);

  useEffect(() => {
    if (!mobile) return;
    updateViewportMaxHeight();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', updateViewportMaxHeight);
    vv?.addEventListener('scroll', updateViewportMaxHeight);
    window.addEventListener('resize', updateViewportMaxHeight);
    const anchor = anchorRef.current;
    const observer =
      anchor && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(updateViewportMaxHeight)
        : null;
    if (anchor && observer) observer.observe(anchor);
    return () => {
      vv?.removeEventListener('resize', updateViewportMaxHeight);
      vv?.removeEventListener('scroll', updateViewportMaxHeight);
      window.removeEventListener('resize', updateViewportMaxHeight);
      observer?.disconnect();
    };
  }, [anchorRef, mobile, updateViewportMaxHeight]);

  useEffect(() => {
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      window.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () => {
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
    };
  }, []);

  const rowPlans = planSlashSectionRows(menu.items, menu.kind);

  return (
    <>
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <PopoverAnchor
          virtualRef={
            anchorRef as RefObject<{ getBoundingClientRect(): DOMRect }>
          }
        />
        <PopoverContent
          ref={panelRef}
          side="top"
          align="start"
          alignOffset={stacked ? 0 : 16}
          sideOffset={mobile ? -mobileOverlap : stacked ? 6 : 8}
          avoidCollisions={compact}
          collisionPadding={mobile ? 4 : stacked ? 8 : 12}
          collisionBoundary={collisionBoundary ?? undefined}
          className="duration-0 data-open:animate-none data-closed:animate-none"
          role={menu.items.length > 0 ? 'listbox' : undefined}
          data-web-shell-slash-menu
          data-web-shell-compact-overlay={stacked ? '' : undefined}
          data-web-shell-mobile-slash-menu={mobile ? '' : undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            const target = event.target;
            if (
              target instanceof Node &&
              (anchorRef.current?.contains(target) ||
                detailRef.current?.contains(target))
            ) {
              event.preventDefault();
            }
          }}
          onPointerDown={() => onPanelInteractStart?.()}
          onPointerUp={() => onPanelInteractEnd?.()}
          onPointerCancel={() => onPanelInteractEnd?.()}
          onTouchStart={() => onPanelInteractStart?.()}
          onTouchEnd={() => onPanelInteractEnd?.()}
          onTouchCancel={() => onPanelInteractEnd?.()}
          onMouseDown={(event) => {
            onPanelInteractStart?.();
            event.preventDefault();
          }}
          onMouseUp={() => onPanelInteractEnd?.()}
          onClick={(event) => event.stopPropagation()}
          onMouseLeave={(event) => {
            const nextTarget = event.relatedTarget;
            if (
              nextTarget instanceof Node &&
              detailRef.current?.contains(nextTarget)
            ) {
              return;
            }
            setHoverDetail(null);
          }}
        >
          <div
            className={styles.slashPanel}
            style={
              viewportMaxHeight !== undefined
                ? ({
                    '--slash-panel-viewport-max-height': `${viewportMaxHeight}px`,
                  } as CSSProperties)
                : undefined
            }
          >
            {menu.items.length === 0 && (loading || loadError) && (
              <div
                role="status"
                className="px-3 py-2 text-xs text-muted-foreground"
              >
                {t(loading ? 'common.loading' : 'composerAdd.loadError')}
              </div>
            )}
            <div className={styles.slashPanelBody}>
              <div
                ref={listRef}
                className={styles.slashList}
                onScroll={() => {
                  const anchor = hoverAnchorRef.current;
                  const list = listRef.current;
                  if (!anchor || !list) return;
                  const anchorRect = anchor.getBoundingClientRect();
                  const listRect = list.getBoundingClientRect();
                  if (
                    anchorRect.bottom <= listRect.top ||
                    anchorRect.top >= listRect.bottom
                  ) {
                    setHoverDetail(null);
                  }
                }}
              >
                {menu.items.map((item, index) => {
                  const plan = rowPlans[index];
                  const display = resolveSlashItemDisplay(
                    item,
                    menu.kind,
                    commandsByName,
                    skillsByName,
                  );
                  return (
                    <div
                      key={`${item.id}:${index}`}
                      className={styles.slashEntry}
                    >
                      {plan.showHeader && (
                        <>
                          {plan.showDivider && (
                            <div className={styles.slashSection} />
                          )}
                          <div className={styles.slashSectionHeader}>
                            <span>{item.section}</span>
                            {plan.count > 0 ? (
                              <span className={styles.slashSectionCount}>
                                {plan.count}
                              </span>
                            ) : null}
                          </div>
                        </>
                      )}
                      <button
                        ref={(node) => {
                          itemRefs.current[index] = node;
                        }}
                        type="button"
                        role="option"
                        aria-selected={index === menu.selectedIndex}
                        data-has-description={item.detail ? '' : undefined}
                        className={`${styles.slashItem} ${
                          index === menu.selectedIndex
                            ? styles.slashItemActive
                            : ''
                        }`}
                        onMouseEnter={(event) => {
                          if (mobile) return;
                          onSelect(index);
                          const payload = hoverPayload(item);
                          if (!payload || stacked) {
                            setHoverDetail(null);
                            return;
                          }
                          hoverAnchorRef.current = event.currentTarget;
                          const rowRect =
                            event.currentTarget.getBoundingClientRect();
                          const boundaryRect =
                            collisionBoundary?.getBoundingClientRect();
                          const left = boundaryRect?.left ?? 0;
                          const right =
                            boundaryRect?.right ?? window.innerWidth;
                          const top = boundaryRect?.top ?? 0;
                          const bottom =
                            boundaryRect?.bottom ?? window.innerHeight;
                          const detailWidth = Math.min(320, right - left - 24);
                          const side =
                            right - rowRect.right >= detailWidth + 8
                              ? 'right'
                              : rowRect.left - left >= detailWidth + 8
                                ? 'left'
                                : rowRect.top - top >= bottom - rowRect.bottom
                                  ? 'top'
                                  : 'bottom';
                          setHoverDetail({ ...payload, side });
                        }}
                        onMouseDown={(event) => {
                          onPanelInteractStart?.();
                          event.preventDefault();
                          event.stopPropagation();
                        }}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onAccept(index);
                        }}
                      >
                        <span className={styles.slashCommand}>
                          {display.menuLabel}
                          {item.argumentHint && (
                            <span className={styles.slashArgumentHint}>
                              {' '}
                              {item.argumentHint}
                            </span>
                          )}
                        </span>
                        {item.detail && (
                          <span className={styles.slashDescription}>
                            {item.detail}
                          </span>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </PopoverContent>
      </Popover>
      <Popover
        open={!stacked && Boolean(hoverDetail)}
        onOpenChange={(open) => {
          if (!open) setHoverDetail(null);
        }}
      >
        <PopoverAnchor
          virtualRef={
            hoverAnchorRef as RefObject<{ getBoundingClientRect(): DOMRect }>
          }
        />
        {hoverDetail && (
          <PopoverContent
            ref={detailRef}
            side={hoverDetail.side}
            align="start"
            sideOffset={8}
            collisionPadding={12}
            collisionBoundary={collisionBoundary ?? undefined}
            className="duration-0 data-open:animate-none data-closed:animate-none"
            data-web-shell-slash-detail
            data-web-shell-slash-detail-side={hoverDetail.side}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onMouseLeave={(event) => {
              const nextTarget = event.relatedTarget;
              if (
                nextTarget instanceof Node &&
                panelRef.current?.contains(nextTarget)
              ) {
                return;
              }
              setHoverDetail(null);
            }}
          >
            <div className={styles.slashDetail}>
              <div className={styles.slashDetailCommand}>
                {hoverDetail.label}
              </div>
              {hoverDetail.extensionName && (
                <div className={styles.slashDetailExtension}>
                  <span className={styles.slashDetailExtensionLabel}>
                    <BlocksIcon
                      className={styles.slashDetailExtensionIcon}
                      aria-hidden="true"
                    />
                    {t('skills.extension')}
                  </span>
                  <span className={styles.slashDetailExtensionName}>
                    {hoverDetail.extensionName}
                  </span>
                </div>
              )}
              {hoverDetail.detail && (
                <div className={styles.slashDetailText}>
                  {hoverDetail.detail}
                </div>
              )}
            </div>
          </PopoverContent>
        )}
      </Popover>
    </>
  );
}

export const ChatEditor = memo(
  forwardRef<EditorHandle, ChatEditorProps>(function ChatEditor(props, ref) {
    const {
      onSubmit,
      onInputTextChange,
      onPromptLinkFillMarkers,
      onDraftReplaced,
      onAttachmentsChange,
      btwEnabled = false,
      onCycleMode,
      cycleModeOnTab = false,
      onToggleShortcuts,
      onCancel,
      isRunning = false,
      isPreparing = false,
      cancelArmed = false,
      disabled = false,
      submitDisabled = false,
      placeholderText = 'Type a message...',
      commands,
      reservedSlashCommandNames,
      resolveSlashCommand,
      skills = [],
      onSkillsOpenChange,
      skillsLoading = false,
      skillsLoadError = false,
      skillsLoaded = false,
      slashCommandCategoryOrder,
      slashArgumentCompleter,
      autoSubmitSlashCommands = false,
      queuedMessages = [],
      onPopQueuedMessages,
      currentMode = 'default',
      availableModes = EXECUTION_APPROVAL_MODES,
      planMode = false,
      modeControlsDisabled = false,
      planControlsDisabled = modeControlsDisabled,
      onTogglePlan,
      currentModel = '',
      modelControlsDisabled = false,
      gitBranch,
      gitContextControl,
      gitWorktree,
      gitCwd,
      gitModeIntent,
      onGitModeIntentChange,
      activeContextMenu: activeContextMenuProp,
      onActiveContextMenuChange,
      gitModeDraft: gitModeDraftProp,
      onGitModeDraftChange,
      gitWorktreeRoot,
      gitStatus,
      onOpenGitDiff,
      onOpenCommit,
      onOpenWorktrees,
      onOpenLog,
      onOpenPrs,
      onCreateWorktreeBranch,
      onHandoff,
      workspaceName,
      workspaceTitle,
      workspaceColor,
      chatWidthMode = '1000',
      showChatWidthToggle = true,
      visibleToolbarActions,
      liveVoicePortalContainer,
      collapsedVoice,
      contextChipPlacement = 'toolbar',
      mobileControlsRow = false,
      welcomeComposer = false,
      renderFirstTasks,
      tokenCount = 0,
      contextWindow = 0,
      contextUsageAlwaysVisible = false,
      contextUsageKnown,
      onShowContextUsage,
      onOpenContextUsage,
      contextUsageControls,
      modelRefresh,
      modelHealthById,
      modelPolicyHint,
      onRefreshModelHealth,
      modelPickerScope,
      modelShortcutsKey,
      modelRoutes,
      availableModels = [],
      onConnectModel,
      unavailableModels,
      mountUnavailableModelTooltip,
      onSelectMode,
      onSelectModel,
      workflowMode,
      workflowModeStatus,
      workflowModePending,
      onWorkflowModeChange,
      reasoning,
      onSelectReasoningEffort,
      workspaces,
      selectedWorkspaceCwd,
      workspaceSelectionDisabled = false,
      workspaceSelectorAlwaysVisible = false,
      workspaceMenuItems,
      onSelectWorkspace,
      onSelectHostedWorkspace,
      scratchWorkspaceSupported = false,
      existingFolderWorkspaceSupported = false,
      standaloneTargetSupported = false,
      selectedStandaloneTarget = false,
      onSelectStandaloneTarget,
      workspaceMutationBusy = false,
      onCreateScratchWorkspace,
      onOpenExistingWorkspace,
      atWorkspaceCwd,
      composerScopeKey,
      addMenuScopeKey,
      disableLegacyHistoryFallback,
      onShellModeChange,
      shellModeEnabled = true,
      oneShotShellMode,
      workspaceFeaturesEnabled = true,
      fileReferenceActions,
      fileUploadTarget,
      persistFileReferences,
      attachmentsEnabled = workspaceFeaturesEnabled,
      textAttachmentsEnabled = attachmentsEnabled,
      onChatWidthModeChange,
      onFocusFooter,
      onSubmitBlockedChange,
      dialogOpen = false,
      followupState,
      onAcceptFollowup,
      onDismissFollowup,
      hasFollowupGroup,
      onFollowupCursorChange,
      sessionId,
      sessionName,
      composerInput,
      composerInputVersion,
      builtinAtProviders,
      atProviders,
      composerTagIcons,
      voiceTarget,
      voiceStatusRevision,
      composerIntegrations,
      onImageIngestionNotice,
      onLocateReplyQuote,
      preparePastedImage,
      onImagePreview,
      draftImagePreviewInComposer,
      onAttachmentPreview,
      compactOverlays = false,
      onCollapseComposer,
    } = props;

    const {
      renderComposerToolbarStart: ToolbarStart,
      renderComposerToolbarEnd: ToolbarEnd,
      renderComposerToolbarRight: ToolbarRight,
      hostOwnsAddMenu = false,
      renderComposerTag,
      renderComposerTagTooltip,
      onComposerTagClick,
      parseUserMessageContent,
      builtinAtProviders: contextBuiltinAtProviders,
      atProviders: contextAtProviders,
      fileUploadEnabled,
      fileUploadDirectory,
      fileDropAction,
      composerVariant = 'default',
      composerGlowEnabled = false,
      modelPicker,
    } = useWebShellCustomization();
    const [advancedMode, setAdvancedMode] = useState(false);
    const simpleVariantEnabled = composerVariant === 'simple';
    const isSimple = simpleVariantEnabled && !advancedMode;
    // At-mention provider props win when set (main composer). Split-view
    // ChatPane omits them and falls back to the App-level customization
    // context. (Unlike the providers, file upload control comes ONLY from
    // the customization context — no prop override exists.)
    const resolvedBuiltinAtProviders =
      builtinAtProviders ?? contextBuiltinAtProviders;
    const resolvedAtProviders = atProviders ?? contextAtProviders;

    // File-upload picker. The @ panel's "Upload file" item reports the browsed
    // directory; we click a hidden <input type="file"> so the browser treats it
    // as part of the user gesture, then upload into that directory.
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const uploadPickerTargetRef = useRef('.');
    const uploadPickerTargetKeyRef = useRef('');
    const uploadPickerRestoreRef = useRef<(() => void) | undefined>(undefined);

    // Resolve the upload target BEFORE useComposerCore so the @ panel's upload
    // item can be capability-gated (hidden on daemons without the feature).
    const uploadWorkspace = useOptionalComposerWorkspace();
    const showModelChannels = useModelChannelsEnabled();
    const uploadTarget = useMemo(() => {
      // The host switch also applies to an explicitly scoped Managed target;
      // daemon targets require their own capability and trust checks below.
      if (fileUploadEnabled === false) return undefined;
      if (fileUploadTarget?.client) return fileUploadTarget;
      if (!uploadWorkspace || !workspaceFeaturesEnabled) return undefined;
      const features = uploadWorkspace.capabilities?.features ?? [];
      if (!features.includes('workspace_file_upload')) return undefined;
      if (atWorkspaceCwd) {
        if (!features.includes('workspace_qualified_rest_core'))
          return undefined;
        // The selected workspace must be present exactly once and trusted.
        const matches = (uploadWorkspace.capabilities?.workspaces ?? []).filter(
          (w) => w.cwd === atWorkspaceCwd,
        );
        if (matches.length !== 1 || matches[0].trusted === false)
          return undefined;
        return {
          client: uploadWorkspace.client.workspaceByCwd(atWorkspaceCwd),
          targetKey: atWorkspaceCwd,
          createReference: undefined,
        };
      }
      const primaryMatches = (
        uploadWorkspace.capabilities?.workspaces ?? []
      ).filter((workspace) => workspace.primary);
      if (primaryMatches.length !== 1 || primaryMatches[0].trusted !== true)
        return undefined;
      return {
        client: uploadWorkspace.client,
        targetKey: '<primary>',
        createReference: undefined,
      };
    }, [
      uploadWorkspace,
      atWorkspaceCwd,
      fileUploadEnabled,
      fileUploadTarget,
      workspaceFeaturesEnabled,
    ]);
    const uploadEnabled = uploadTarget !== undefined;
    const maxUploadBytes =
      fileUploadTarget?.maxBytes ??
      uploadWorkspace?.capabilities?.limits?.maxWorkspaceFileUploadBytes ??
      50 * 1024 * 1024;
    const uploadTargetKey = `${sessionId ?? '<no-session>'}:${
      uploadTarget?.targetKey ?? '<none>'
    }`;
    const [tablePaste, setTablePaste] = useState<TablePaste>();
    const [pendingDropFiles, setPendingDropFiles] = useState<File[] | null>(
      null,
    );
    useLayoutEffect(() => {
      setPendingDropFiles(null);
    }, [disabled, uploadTargetKey, attachmentsEnabled, fileDropAction]);

    // -- File upload ----------------------------------------------------------
    // The hook's cancel/reset granularity includes the session: ChatEditor is
    // shared across sessions (a switch swaps the doc in the same EditorView),
    // so an upload that survives a same-workspace session switch would append
    // its @file reference to the other session's draft.
    const fileUpload = useFileUpload({
      client: uploadTarget?.client,
      maxBytes: maxUploadBytes,
      targetKey: uploadTargetKey,
    });

    const triggerFilePicker = useCallback(
      (targetDir: string, restoreQuery?: () => void) => {
        uploadPickerTargetRef.current = targetDir;
        uploadPickerTargetKeyRef.current = uploadTargetKey;
        uploadPickerRestoreRef.current = restoreQuery;
        fileInputRef.current?.click();
      },
      [uploadTargetKey],
    );

    // A pending picker restore belongs to the CURRENT target's draft. Flush
    // it before a target change (session switch, capability flip) persists or
    // replaces the doc: afterwards the editor holds another draft, and the
    // layout effect runs before the composer's passive session-swap effect
    // saves the outgoing draft. Also covers the picker being torn down while
    // the OS dialog is open — no cancel/change event will ever arrive.
    useLayoutEffect(() => {
      const restore = uploadPickerRestoreRef.current;
      uploadPickerRestoreRef.current = undefined;
      restore?.();
    }, [uploadTargetKey]);

    const handleComposerTagClick = useCallback(
      (info: Parameters<NonNullable<typeof onComposerTagClick>>[0]) => {
        if (isPreviewableFileComposerTag(info.tag)) {
          onAttachmentPreview?.({
            name: info.tag.value.split(/[\\/]/).pop() ?? info.tag.value,
            workspacePath: info.tag.value,
          });
        }
        onComposerTagClick?.(info);
      },
      [onAttachmentPreview, onComposerTagClick],
    );

    const [voiceActive, setVoiceActive] = useState(false);
    const voiceButtonRef = useRef<VoiceButtonHandle>(null);
    // Assigned below once insertVoiceText exists; useComposerCore awaits it
    // before a user-initiated submit so dictation lands in the sent message.
    const prepareVoiceSubmitRef = useRef<() => Promise<void>>(async () => {});
    const preparedInsertRef = useRef<((text: string) => void) | null>(null);
    const workflowSignature = [
      workflowMode?.requested,
      workflowMode?.effective,
      workflowMode?.available,
      workflowModePending,
      modeControlsDisabled,
      planControlsDisabled,
    ].join(':');
    const core = useComposerCore({
      preparedInsertRef,
      planMode,
      workflowSignature,
      collapsedVoice,
      continuationDraft: props.continuationDraft,
      onSubmit,
      // Only install the finalizer while a capture is active (voiceActive
      // stays true through transcribing), so plain typed sends keep the
      // synchronous submit path.
      prepareSubmit: voiceActive
        ? () => prepareVoiceSubmitRef.current()
        : undefined,
      onInputTextChange,
      onPromptLinkFillMarkers,
      onDraftReplaced,
      onCycleMode,
      cycleModeOnTab,
      onToggleShortcuts,
      disabled,
      submitDisabled: submitDisabled || !!tablePaste,
      onTablePaste: setTablePaste,
      fileDragEnabled: attachmentsEnabled,
      placeholderText,
      commands,
      reservedSlashCommandNames,
      resolveSlashCommand,
      skills,
      allowEmptySlashMenu:
        Boolean(onSkillsOpenChange) &&
        (!skillsLoaded || skillsLoading || skillsLoadError),
      slashCommandCategoryOrder,
      slashArgumentCompleter,
      autoSubmitSlashCommands,
      queuedMessages,
      onPopQueuedMessages,
      currentMode,
      onFocusFooter,
      dialogOpen: dialogOpen || pendingDropFiles !== null || !!tablePaste,
      followupState,
      onAcceptFollowup,
      onDismissFollowup,
      hasFollowupGroup,
      onFollowupCursorChange,
      sessionId,
      sessionName,
      composerInput,
      composerInputVersion,
      builtinAtProviders: resolvedBuiltinAtProviders,
      atProviders: resolvedAtProviders,
      atWorkspaceCwd,
      composerScopeKey,
      disableLegacyHistoryFallback:
        disableLegacyHistoryFallback ?? composerScopeKey === 'standalone',
      shellModeEnabled,
      oneShotShellMode,
      attachmentsEnabled,
      textAttachmentsEnabled,
      workspaceFeaturesEnabled,
      fileReferenceActions,
      persistFileReferences,
      composerTagIcons,
      parseUserMessageContent,
      renderComposerTag,
      renderComposerTagTooltip,
      onComposerTagClick,
      onFileTagClick: handleComposerTagClick,
      onImageIngestionNotice,
      preparePastedImage,
      onFileUploadRequest: uploadEnabled ? triggerFilePicker : undefined,
      workspaceUploadBusy: fileUpload.isBusy,
      editorTheme: CHAT_EDITOR_THEME,
    });

    useLayoutEffect(() => {
      setTablePaste(undefined);
    }, [
      sessionId,
      composerScopeKey,
      atWorkspaceCwd,
      props.continuationDraft,
      disabled,
      attachmentsEnabled,
      textAttachmentsEnabled,
      core.shellMode,
      dialogOpen,
    ]);

    useLayoutEffect(() => {
      if (!core.shellMode) return;
      onShellModeChange?.(true);
      return () => onShellModeChange?.(false);
    }, [core.shellMode, onShellModeChange]);

    const composerSubmitBlocked = core.submitBlocked || core.submitPreparing;
    const onSubmitBlockedChangeRef = useRef(onSubmitBlockedChange);
    onSubmitBlockedChangeRef.current = onSubmitBlockedChange;
    useEffect(() => {
      onSubmitBlockedChange?.(composerSubmitBlocked);
    }, [composerSubmitBlocked, onSubmitBlockedChange]);
    useEffect(
      () => () => {
        onSubmitBlockedChangeRef.current?.(false);
      },
      [],
    );

    const { t, language } = useI18n();
    const theme = useTheme();
    const composerId = useId();
    const pickerContext = useMemo<ModelPickerContext>(
      () => ({
        composerId,
        sessionId: modelPickerScope?.sessionId,
        workspaceId: modelPickerScope?.workspaceId,
        workspaceCwd: modelPickerScope?.workspaceCwd,
        daemonBaseUrl: modelPickerScope?.daemonBaseUrl,
        currentModelId: currentModel || undefined,
        language,
        theme,
      }),
      [
        composerId,
        modelPickerScope?.sessionId,
        modelPickerScope?.workspaceId,
        modelPickerScope?.workspaceCwd,
        modelPickerScope?.daemonBaseUrl,
        currentModel,
        language,
        theme,
      ],
    );

    useImperativeHandle(ref, () => core.handle, [core.handle]);

    const addComposerTags = core.addTags;
    const clearImageDragState = core.clearImageDragState;
    const focusComposer = core.focus;
    const [previewImage, setPreviewImage] = useState<PromptImage | null>(null);
    if (previewImage && !core.pastedImages.includes(previewImage)) {
      setPreviewImage(null);
    }
    const draftImagePreviewId = useId();
    const getComposerText = core.getText;
    const { insertText } = core;
    const insertComposerText = useCallback(
      (text: string) => (preparedInsertRef.current ?? insertText)(text),
      [insertText],
    );
    const ingestFiles = core.ingestFiles;
    const insertUploadReference = useCallback(
      (path: string) => {
        const serialized = fileReferenceInsertText(path).trim();
        addComposerTags(
          [
            uploadTarget?.createReference?.(path) ?? {
              id: `file:${serialized}`,
              kind: 'file',
              value: path,
              serialized,
            },
          ],
          { placement: 'inline', position: 'end' },
        );
      },
      [addComposerTags, uploadTarget],
    );
    const uploadStatusText = (upload: FileUploadItem): string => {
      switch (upload.status) {
        case 'pending':
          return t('composer.upload.pending');
        case 'uploading':
          return `${t('composer.upload.uploading')} ${Math.round(
            upload.progress * 100,
          )}%`;
        case 'done':
          return upload.resultPath !== undefined &&
            upload.resultPath !== upload.targetPath
            ? `${t('composer.upload.renamed')} ${upload.resultPath}`
            : t('composer.upload.done');
        case 'error':
          return (
            upload.error ??
            (upload.errorCode === 'tooLarge'
              ? t('composer.upload.error.tooLarge', {
                  limit: `${Math.round(maxUploadBytes / (1024 * 1024))} MiB`,
                })
              : upload.errorCode === 'noDaemon'
                ? t('composer.upload.error.noDaemon')
                : upload.errorCode === 'tooManyFiles'
                  ? t('composer.upload.error.tooManyFiles', {
                      count: upload.skippedCount ?? 0,
                    })
                  : t('composer.upload.error'))
          );
      }
    };
    const { sessionDragActive, clearSessionDrag, handleSessionDrag } =
      useSessionReferenceDrop(core, atWorkspaceCwd);
    const [uploadDragActive, setUploadDragActive] = useState(false);
    const uploadDragDepthRef = useRef(0);
    const uploadDropEnabled =
      uploadEnabled && (!attachmentsEnabled || fileDropAction !== 'attach');
    const handleUploadDragEnter = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (
          !uploadDropEnabled ||
          disabled ||
          !event.dataTransfer.types.includes('Files')
        )
          return;
        event.preventDefault();
        uploadDragDepthRef.current += 1;
        setUploadDragActive(true);
      },
      [uploadDropEnabled, disabled],
    );
    const handleUploadDragOver = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (
          !uploadDropEnabled ||
          disabled ||
          !event.dataTransfer.types.includes('Files')
        )
          return;
        event.preventDefault();
      },
      [uploadDropEnabled, disabled],
    );
    function handleDragLeave(event: ReactDragEvent<HTMLDivElement>) {
      if (
        !(event.relatedTarget instanceof Node) ||
        !event.currentTarget.contains(event.relatedTarget)
      ) {
        clearSessionDrag();
      }
      if (uploadDragDepthRef.current === 0) return;
      uploadDragDepthRef.current = Math.max(0, uploadDragDepthRef.current - 1);
      if (uploadDragDepthRef.current === 0) setUploadDragActive(false);
    }
    const clearUploadDragState = useCallback(() => {
      uploadDragDepthRef.current = 0;
      setUploadDragActive(false);
    }, []);
    // Shell regions outside the drop-handling surface (e.g. the upload
    // strip) must still cancel file drags; an uncancelled drop navigates
    // the tab to the file, tearing down the SPA mid-turn.
    const cancelShellFileDrag = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      },
      [],
    );
    // `uploadFiles` is a stable callback from the hook; depend on it (not the
    // freshly-created `fileUpload` object) so these handlers are not rebuilt
    // on every render.
    const uploadFiles = fileUpload.uploadFiles;
    const handleUploadDrop = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (!event.dataTransfer.types.includes('Files')) {
          core.imageTransferHandlers.onDropCapture(event);
          return;
        }
        const files = collectDroppedFiles(event.dataTransfer);
        uploadDragDepthRef.current = 0;
        setUploadDragActive(false);
        if (pendingDropFiles !== null) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (disabled) {
          // Cancel the drop itself; otherwise the browser navigates the tab
          // to the dropped file, tearing down the Web Shell SPA mid-turn.
          event.preventDefault();
          return;
        }
        if (!uploadEnabled || files.length === 0) {
          if (attachmentsEnabled) {
            core.imageTransferHandlers.onDropCapture(event);
          } else {
            event.preventDefault();
          }
          return;
        }
        clearImageDragState();
        event.preventDefault();
        event.stopPropagation();
        if (!attachmentsEnabled || fileDropAction === 'upload') {
          uploadFiles(files, fileUploadDirectory ?? '.', insertUploadReference);
          focusComposer();
        } else if (fileDropAction === 'attach') {
          ingestFiles(files);
          focusComposer();
        } else {
          setPendingDropFiles(files);
        }
      },
      [
        core.imageTransferHandlers,
        clearImageDragState,
        disabled,
        attachmentsEnabled,
        fileDropAction,
        focusComposer,
        fileUploadDirectory,
        ingestFiles,
        insertUploadReference,
        uploadFiles,
        pendingDropFiles,
        uploadEnabled,
      ],
    );
    const referenceDroppedFiles = useCallback(() => {
      if (!pendingDropFiles) return;
      ingestFiles(pendingDropFiles);
      setPendingDropFiles(null);
    }, [ingestFiles, pendingDropFiles]);
    const uploadDroppedFiles = useCallback(() => {
      if (!pendingDropFiles) return;
      uploadFiles(
        pendingDropFiles,
        fileUploadDirectory ?? '.',
        insertUploadReference,
      );
      setPendingDropFiles(null);
    }, [
      fileUploadDirectory,
      insertUploadReference,
      pendingDropFiles,
      uploadFiles,
    ]);
    // -- Composer add menu (`+`) ---------------------------------------------
    const showAddMenuAction =
      !hostOwnsAddMenu &&
      (isSimple || visibleToolbarActions?.includes('addMenu'));
    const getAddMenuWorkspaceActions = useCallback(
      () => core.workspaceActionsRef.current,
      [core.workspaceActionsRef],
    );
    const handleAddMenuFiles = useCallback(
      (files: File[], destination: 'attach' | 'upload') => {
        if (destination === 'upload') {
          if (!uploadEnabled) return;
          uploadFiles(files, fileUploadDirectory ?? '.', insertUploadReference);
        } else {
          ingestFiles(files);
        }
        focusComposer();
      },
      [
        fileUploadDirectory,
        focusComposer,
        ingestFiles,
        insertUploadReference,
        uploadEnabled,
        uploadFiles,
      ],
    );
    const handleAddMenuInsertReference = useCallback(
      async (tag: WebShellComposerTag) => {
        const actions = core.workspaceActionsRef.current;
        try {
          if (tag.kind === 'file' && actions?.prepareFileReference) {
            tag = await actions.prepareFileReference(tag);
            if (core.workspaceActionsRef.current !== actions) return;
          }
        } catch {
          return;
        }
        addComposerTags([tag], { placement: 'inline', position: 'end' });
        const view = core.viewRef.current;
        if (view) {
          view.dispatch({
            selection: { anchor: view.state.doc.length },
            scrollIntoView: true,
          });
        }
        focusComposer();
      },
      [addComposerTags, core.viewRef, core.workspaceActionsRef, focusComposer],
    );
    const handleAddMenuPrependSkill = useCallback(
      (invocation: string) => {
        const view = core.viewRef.current;
        const spec = computePrependSkillTransaction(
          view ? view.state.doc.toString() : core.getText(),
          invocation,
        );
        if (!spec) return focusComposer();
        if (view) {
          view.dispatch(spec);
          view.focus();
        } else {
          core.mobileComposer?.textareaRef.current?.setSelectionRange(0, 0);
          core.insertText(spec.changes.insert);
        }
      },
      [core, focusComposer],
    );
    const handleAddMenuBtw = () => {
      if (
        !btwEnabled ||
        disabled ||
        isPreparing ||
        core.shellMode ||
        core.pendingImageBatchCount > 0 ||
        core.handle.hasAttachments()
      ) {
        return;
      }
      const text = core.getText();
      const prefix = /^\s*\/btw(?=\s|$)/i;
      const nextText = prefix.test(text)
        ? text.replace(prefix, '/btw')
        : `/btw ${text}`;
      if (nextText !== text) core.setText(nextText);
      focusComposer();
    };
    const handleUploadPickerChange = useCallback(
      (event: ReactChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files ?? []);
        const targetDir = uploadPickerTargetRef.current;
        const capturedKey = uploadPickerTargetKeyRef.current;
        const restore = uploadPickerRestoreRef.current;
        uploadPickerRestoreRef.current = undefined;
        event.target.value = '';
        // Only upload if the target workspace is unchanged since the picker
        // opened; otherwise a stale directory path would land in the newly
        // selected workspace (the hook's generation cancel only clears items
        // already queued, not this fresh call).
        if (
          files.length > 0 &&
          capturedKey !== '' &&
          capturedKey === uploadTargetKey
        ) {
          const queued = uploadFiles(files, targetDir, insertUploadReference);
          if (queued === 0) {
            // Every chosen file was rejected locally (e.g. all oversized):
            // the picker closed without any upload, so give the query back.
            restore?.();
          }
        } else {
          // The @ panel deleted the mention query before opening the picker.
          // A blocked or empty selection must give it back, like the native
          // cancel path does, instead of silently eating the typed text.
          restore?.();
        }
      },
      [uploadFiles, insertUploadReference, uploadTargetKey],
    );
    useEffect(() => {
      // React only wires `cancel` on <dialog>; the file input needs a native
      // listener. `cancel` does not bubble, so delegation cannot see it.
      const input = fileInputRef.current;
      if (!uploadEnabled || !input) return;
      const onCancel = () => {
        const restore = uploadPickerRestoreRef.current;
        uploadPickerRestoreRef.current = undefined;
        restore?.();
      };
      input.addEventListener('cancel', onCancel);
      return () => input.removeEventListener('cancel', onCancel);
    }, [uploadEnabled]);

    useEffect(() => {
      if (!uploadDragActive && !sessionDragActive) return;
      const clearDragState = () => {
        clearUploadDragState();
        clearSessionDrag();
      };
      window.addEventListener('dragend', clearDragState);
      window.addEventListener('blur', clearDragState);
      return () => {
        window.removeEventListener('dragend', clearDragState);
        window.removeEventListener('blur', clearDragState);
      };
    }, [
      clearUploadDragState,
      clearSessionDrag,
      uploadDragActive,
      sessionDragActive,
    ]);
    useEffect(() => {
      if (disabled || !uploadDropEnabled) clearUploadDragState();
    }, [clearUploadDragState, disabled, uploadDropEnabled]);

    useEffect(() => {
      onAttachmentsChange?.(core.hasAttachments);
    }, [core.hasAttachments, onAttachmentsChange]);

    const planDescriptionId = useId();
    const workflowChipDescriptionId = useId();
    const workflowSwitchDescriptionId = useId();
    const modeItems = useMemo<DropdownItem[]>(
      () =>
        EXECUTION_APPROVAL_MODES.filter((id) =>
          availableModes.includes(id),
        ).map((id) => ({
          id,
          label: getModeListLabel(id, t),
          description: t(`mode.desc.${id}`),
          icon: <ModeIcon mode={id} />,
          danger: id === 'yolo',
        })),
      [availableModes, t],
    );
    const modeItemIds = modeItems.map((item) => item.id).join(',');
    const [modeDropdownOpen, setModeDropdownOpen] = useState(false);
    // Focus held by the mode control is recorded rather than read back: the
    // trigger is natively disabled the moment the list empties or the
    // controls lock, and a focused element blurs to the body there and then,
    // as does a popover row whose row unmounts. Any focus inside the control
    // sets this; a blur that lands on another element ends the ownership, one
    // that lands nowhere (the body) does not.
    const modeControlGone = modeControlsDisabled || availableModes.length === 0;
    const modeControlHadFocusRef = useRef(false);
    // The control's last focused element — the trigger or a popover row. A
    // changed row set is not itself a loss: a widening, or a narrowing that
    // kept this element, takes nothing the user had, and handing off there
    // would steal focus back to the composer from wherever it landed.
    const modeControlFocusedElementRef = useRef<HTMLElement | null>(null);
    const previousModeItemIdsRef = useRef(modeItemIds);
    useEffect(() => {
      const rowsChanged = previousModeItemIdsRef.current !== modeItemIds;
      previousModeItemIdsRef.current = modeItemIds;
      const focusedElement = modeControlFocusedElementRef.current;
      const focusedElementLost =
        focusedElement !== null && !focusedElement.isConnected;
      if (!modeControlGone && (!rowsChanged || !focusedElementLost)) return;
      // A narrowing keeps the picker open; only an empty or locked control
      // closes it.
      if (modeControlGone) setModeDropdownOpen(false);
      const hadFocus = modeControlHadFocusRef.current;
      const toolbar =
        mobileControlsRowRef.current ??
        toolbarLeadingRef.current ??
        toolbarRef.current;
      const doc = toolbar?.ownerDocument;
      const active = getShadowAwareActiveElement(toolbar);
      if (active !== null && active !== doc?.body && active.isConnected) {
        // Focus that is anywhere but lost is somewhere the user put it. The
        // handoff takes it only from this instance's own mode control — the
        // picker's rows are portaled, so toolbar containment can never vouch
        // for them, but the recorded element can: only focus inside this
        // control sets it, and another instance's row can never match it —
        // and only once the control is gone: a row that survived a narrowing
        // and an enabled trigger both keep their focus.
        if (!(active instanceof HTMLElement)) return;
        const inModeControl = active.closest(
          '[data-web-shell-mode-popover], [data-web-shell-mode-sheet], [data-web-shell-mode-button]',
        );
        if (
          !modeControlGone ||
          !inModeControl ||
          (active !== modeControlFocusedElementRef.current &&
            toolbar?.contains(active) !== true)
        )
          return;
      } else if (!hadFocus) {
        // Nothing ties a body-level focus to this control without the record.
        return;
      }
      if (!disabled && !isCoarsePointerDevice()) {
        modeControlHadFocusRef.current = false;
        modeControlFocusedElementRef.current = null;
        focusComposer();
        return;
      }
      // The mode control itself is disabled, so it cannot be the target — and
      // nor can a disabled control beside it. With none focusable, the
      // enabled composer is still a better resting place than the body.
      const target = toolbar?.querySelector<HTMLElement>(
        '[data-web-shell-toolbar-popover-trigger]:not(:disabled), [data-web-shell-plan-button]:not(:disabled):not([aria-disabled])',
      );
      if (target) {
        modeControlHadFocusRef.current = false;
        modeControlFocusedElementRef.current = null;
        target.focus();
      } else if (!disabled) {
        modeControlHadFocusRef.current = false;
        modeControlFocusedElementRef.current = null;
        focusComposer();
      }
    }, [modeItemIds, modeControlGone, disabled, focusComposer]);
    const mobileModelSheet = useIsLargeScreen(MODEL_SHEET_QUERY);
    const { modelDropdownOpen, setModelDropdownOpen, closePickers, hover } =
      useComposerHover(
        mobileModelSheet ||
          modeDropdownOpen ||
          modelControlsDisabled ||
          !!core.slashMenu ||
          !!core.atMenu,
        pickerContext,
      );
    const onRefreshModelHealthRef = useRef(onRefreshModelHealth);
    onRefreshModelHealthRef.current = onRefreshModelHealth;
    useEffect(() => {
      if (modelDropdownOpen) void onRefreshModelHealthRef.current?.();
    }, [modelDropdownOpen]);
    const choices = useComposerEffort({
      scope: pickerContext,
      currentModel,
      reasoning,
      disabled: modelControlsDisabled,
      onModel: onSelectModel,
      onEffort: onSelectReasoningEffort,
      open: modelDropdownOpen,
      close: () => {
        closePickers();
        if (!mobileModelSheet) core.focus();
      },
    });
    useEffect(() => {
      if (modelControlsDisabled && !choices.busy && !mobileModelSheet) {
        closePickers();
      }
    }, [modelControlsDisabled, choices.busy, mobileModelSheet, closePickers]);
    const [internalActiveContextMenu, setInternalActiveContextMenu] = useState<
      'workspace' | 'git' | 'branch' | null
    >(null);
    const activeContextMenu =
      activeContextMenuProp !== undefined
        ? activeContextMenuProp
        : internalActiveContextMenu;
    const setActiveContextMenu =
      onActiveContextMenuChange ?? setInternalActiveContextMenu;
    const [workspaceNewSubOpen, setWorkspaceNewSubOpen] = useState(false);
    const branchPickerPreservedStateRef =
      useRef<BranchPickerPreservedState | null>(null);
    const setContextMenuOpen = useCallback(
      (owner: 'workspace' | 'git' | 'branch', open: boolean) => {
        if (open) {
          setActiveContextMenu(owner);
          return;
        }
        setActiveContextMenu((current) => (current === owner ? null : current));
      },
      [setActiveContextMenu],
    );
    const [internalGitModeDraft, setInternalGitModeDraft] =
      useState<GitModePopoverDraft>({
        selectedMode: gitModeIntent?.mode ?? 'current',
        branchName: gitModeIntent?.mode === 'branch' ? gitModeIntent.name : '',
      });
    const gitModeDraft = gitModeDraftProp ?? internalGitModeDraft;
    const setGitModeDraft = onGitModeDraftChange ?? setInternalGitModeDraft;
    const isMobile = Boolean(core.mobileComposer);
    // Touch-down blur guard shared by the mobile Send and Stop controls. Do
    // not dismiss the software keyboard between touch-down and click: the
    // resulting viewport resize would move the control out from under the same
    // tap before its click is dispatched (#12462).
    //
    // Gate it on the pointer that started the press, not the composer backend:
    // the history-search panel closes on an *unprevented* window `mousedown`
    // (useComposerCore's outside handler bails on `defaultPrevented`), so
    // swallowing a real mouse press would leave the panel open over the
    // just-sent draft. A finger always emits `touchstart` first — which closes
    // the panel — before the compatibility `mousedown`, so only touch presses
    // suppress the blur.
    const pressWasTouchRef = useRef(false);
    const ignoreStopTapUntil = useRef(0);
    const touchDownGuard = {
      onTouchStart: () => {
        pressWasTouchRef.current = true;
      },
      onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
        pressWasTouchRef.current = event.pointerType !== 'mouse';
      },
      onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
        if (pressWasTouchRef.current) event.preventDefault();
      },
    };
    const [mobileFocused, setMobileFocused] = useState(false);
    const mobileFocus = useMobileEditingFocus();
    const [expandedEditor, setExpandedEditor] = useState(false);
    const expandedSelectionRef = useRef<[number, number]>([0, 0]);
    const BranchPickerPopoverComponent =
      composerIntegrations?.BranchPickerPopover;
    const VoiceButtonComponent = composerIntegrations?.VoiceButton;
    const LiveVoiceButtonComponent = composerIntegrations?.LiveVoiceButton;

    useEffect(() => {
      setExpandedEditor(false);
    }, [sessionId, atWorkspaceCwd, disabled]);
    const containerRef = useRef<HTMLDivElement>(null);
    const slashPanelRef = useRef<HTMLDivElement>(null);
    const slashDetailRef = useRef<HTMLDivElement>(null);
    const atPanelRef = useRef<HTMLDivElement>(null);
    const toolbarRef = useRef<HTMLDivElement>(null);
    const mobileControlsRowRef = useRef<HTMLDivElement>(null);
    const toolbarLeadingRef = useRef<HTMLDivElement>(null);
    const toolbarRightRef = useRef<HTMLDivElement>(null);
    const toolbarStartRef = useRef<HTMLDivElement>(null);
    const toolbarEndRef = useRef<HTMLDivElement>(null);
    const toolbarRightCustomRef = useRef<HTMLDivElement>(null);
    const toolbarMeasurementsRef = useRef<HTMLDivElement>(null);
    const widthToggleRef = useRef<HTMLButtonElement>(null);
    const [widthToggleFits, setWidthToggleFits] = useState(false);
    const [mobileLiveTriggerFits, setMobileLiveTriggerFits] = useState(false);
    const [toolbarLabelVisibility, setToolbarLabelVisibility] = useState({
      workspaceSelect: false,
      workspace: false,
      gitBranchDetails: false,
      gitBranch: false,
      mode: false,
      plan: false,
      workflow: false,
      model: false,
    });
    const toolbarLabelVisibilityRef = useRef(toolbarLabelVisibility);
    toolbarLabelVisibilityRef.current = toolbarLabelVisibility;
    const [lastConfirmedModelLabel, setLastConfirmedModelLabel] = useState('');
    const slashMenu = core.slashMenu;
    const closeSlashMenu = core.closeSlashMenu;
    const atMenu = core.atMenu;
    const closeAtMenu = core.closeAtMenu;
    const hasSlashMenu = Boolean(slashMenu);
    const [skillSubmenuOpen, setSkillSubmenuOpen] = useState(false);
    const skillsOpen = hasSlashMenu || skillSubmenuOpen;
    useEffect(() => {
      onSkillsOpenChange?.(skillsOpen);
      return () => onSkillsOpenChange?.(false);
    }, [onSkillsOpenChange, skillsOpen]);
    const hasAtMenu = Boolean(atMenu);
    const editorViewRef = core.viewRef;
    const slashPanelPointerActiveRef = useRef(false);
    const slashPanelPointerTimerRef = useRef<number | null>(null);
    const clearSlashPanelPointerState = useCallback(() => {
      if (slashPanelPointerTimerRef.current !== null) {
        window.clearTimeout(slashPanelPointerTimerRef.current);
        slashPanelPointerTimerRef.current = null;
      }
      slashPanelPointerActiveRef.current = false;
    }, []);
    const markSlashPanelPointerStart = useCallback(() => {
      if (slashPanelPointerTimerRef.current !== null) {
        window.clearTimeout(slashPanelPointerTimerRef.current);
        slashPanelPointerTimerRef.current = null;
      }
      slashPanelPointerActiveRef.current = true;
    }, []);
    const markSlashPanelPointerEnd = useCallback(() => {
      if (slashPanelPointerTimerRef.current !== null) {
        window.clearTimeout(slashPanelPointerTimerRef.current);
      }
      // iOS Safari can blur the textarea between touchend and synthetic click;
      // keep the menu open across that brief gap so tapping a skill registers.
      slashPanelPointerTimerRef.current = window.setTimeout(() => {
        slashPanelPointerTimerRef.current = null;
        slashPanelPointerActiveRef.current = false;
      }, 400);
    }, []);
    useEffect(() => {
      if (!hasSlashMenu) {
        clearSlashPanelPointerState();
      }
    }, [clearSlashPanelPointerState, hasSlashMenu]);
    useEffect(() => clearSlashPanelPointerState, [clearSlashPanelPointerState]);

    useEffect(() => {
      if (!hasSlashMenu && !hasAtMenu) return;
      const onPointerOutside = (event: Event) => {
        const target = event.target;
        const container = containerRef.current;
        if (
          target instanceof Node &&
          container &&
          !container.contains(target) &&
          !slashPanelRef.current?.contains(target) &&
          !slashDetailRef.current?.contains(target) &&
          !atPanelRef.current?.contains(target)
        ) {
          closeSlashMenu();
          closeAtMenu();
        }
      };
      window.addEventListener('mousedown', onPointerOutside);
      window.addEventListener('touchstart', onPointerOutside);
      return () => {
        window.removeEventListener('mousedown', onPointerOutside);
        window.removeEventListener('touchstart', onPointerOutside);
      };
    }, [hasAtMenu, hasSlashMenu, closeAtMenu, closeSlashMenu]);

    useEffect(() => {
      if (!composerGlowEnabled) return undefined;
      const glowRoot = containerRef.current;
      const inputEl = editorViewRef.current?.contentDOM;
      if (!glowRoot || !inputEl) return undefined;
      return attachComposerGlow(glowRoot, inputEl);
    }, [composerGlowEnabled, editorViewRef]);

    const visibleActionSet = useMemo(() => {
      if (!visibleToolbarActions) return null;
      const activeActions = visibleToolbarActions.filter((action) =>
        ACTIVE_TOOLBAR_ACTION_SET.has(action),
      );
      return new Set(activeActions);
    }, [visibleToolbarActions]);
    const showToolbarAction = (action: ComposerToolbarAction) => {
      if (!visibleActionSet) return true;
      return visibleActionSet.has(action);
    };
    const showVoiceToolbarAction = showToolbarAction('voice');
    const voiceBridge = useComposerVoiceBridge({
      VoiceButtonComponent,
      LiveVoiceButtonComponent,
      voiceActive,
      setVoiceActive,
      voiceButtonRef,
      prepareVoiceSubmitRef,
      getComposerText,
      insertComposerText,
      focusComposer,
      submitComposerText: core.submitText,
      isSimple,
      sessionId,
      atWorkspaceCwd,
      showVoiceToolbarAction,
      collapsedVoice,
    });
    // A host with no details surface — the embedded side-task pane, which
    // already lives inside the right panel — keeps the transcript snapshot as
    // its only way to read the breakdown, and only that case advertises it.
    const contextRingAction = onOpenContextUsage ?? onShowContextUsage;
    const contextRingHint = Boolean(onShowContextUsage) && !onOpenContextUsage;
    const knownContextUsage =
      contextUsageKnown ?? (contextWindow > 0 && tokenCount > 0);
    const showModeAction = showToolbarAction('approvalMode');
    const showPlanAction = Boolean(
      onTogglePlan && visibleActionSet?.has('plan'),
    );
    // Plan is chosen rarely, so its entry lives in the add menu and the toolbar
    // carries only a dismissible chip while Plan is on. A composer whose host
    // lists `plan` without `addMenu` has no menu to hold the entry and keeps
    // the toolbar switch.
    const showPlanInAddMenu = showPlanAction && Boolean(showAddMenuAction);
    const showPlanChip = showPlanInAddMenu && planMode;
    const showPlanSwitch = showPlanAction && !showPlanInAddMenu;
    const showPlanToolbarControl = showPlanChip || showPlanSwitch;
    // The chip is the one Plan control that unmounts when Plan turns off, and
    // it can do so while it holds keyboard focus: its own click cannot move
    // focus into an input that is disabled, and Plan can also end with no
    // click at all, when the host reports the mode changed. Focus would then
    // fall to the body and the next Tab would restart at the top of the page,
    // so it is handed on: to the input, or past a disabled one to a toolbar
    // control beside where the chip was.
    const planChipHadFocusRef = useRef(false);
    const handOffChipFocus = useCallback(() => {
      const toolbar = mobileControlsRowRef.current ?? toolbarLeadingRef.current;
      // Focus that is anywhere but lost is somewhere the user put it.
      const doc = toolbar?.ownerDocument;
      const active = getShadowAwareActiveElement(toolbar);
      if (active && active !== doc?.body) return;
      // Not the input on a coarse pointer: a focus outside a gesture claims
      // the active element there without opening the keyboard, and later taps
      // may then raise no keyboard at all, which is why the Composer gates its
      // own focus restoration the same way. A button has neither problem.
      if (!disabled && !isCoarsePointerDevice()) {
        focusComposer();
        return;
      }
      // The permission control is disabled for as long as a mode change is in
      // flight, which can outlast the chip; the model control never is.
      toolbar
        ?.querySelector<HTMLElement>(
          '[data-web-shell-mode-button]:not(:disabled), [data-web-shell-model-button]',
        )
        ?.focus();
    }, [disabled, focusComposer]);
    useLayoutEffect(() => {
      if (showPlanChip || !planChipHadFocusRef.current) return;
      planChipHadFocusRef.current = false;
      handOffChipFocus();
    }, [showPlanChip, handOffChipFocus]);
    const shellChipHadFocusRef = useRef(false);
    useLayoutEffect(() => {
      if (core.shellMode || !shellChipHadFocusRef.current) return;
      shellChipHadFocusRef.current = false;
      handOffChipFocus();
    }, [core.shellMode, handOffChipFocus]);
    // Workflow, like Plan, is toggled from the add menu, so the toolbar shows
    // a dismissible chip while the saved preference is on — including while
    // it cannot take effect, since that is when turning it off matters most.
    // A composer whose host takes the add menu away has no menu to hold the
    // entry and keeps a toolbar switch instead, so the saved preference can
    // still be turned both ways.
    const showWorkflowAction = showToolbarAction('workflowMode');
    const showWorkflowInAddMenu =
      showWorkflowAction && Boolean(showAddMenuAction);
    const workflowControl = showWorkflowAction
      ? getWorkflowModeControlState(
          {
            workflowMode,
            workflowModeStatus,
            workflowModePending,
            onWorkflowModeChange,
          },
          language,
        )
      : null;
    const showWorkflowChip =
      showWorkflowInAddMenu && Boolean(workflowControl?.mode?.requested);
    const showWorkflowSwitch =
      showWorkflowAction && !showWorkflowInAddMenu && workflowControl !== null;
    const workflowChipUnavailable =
      showWorkflowChip && workflowControl?.mode?.effective === false;
    const workflowChipTooltip = workflowControl
      ? workflowControl.disabled
        ? workflowControl.description
        : `${workflowControl.description} ${workflowControl.messages.clickToTurnOff}`
      : '';
    const workflowChipHadFocusRef = useRef(false);
    useLayoutEffect(() => {
      if (showWorkflowChip || !workflowChipHadFocusRef.current) return;
      workflowChipHadFocusRef.current = false;
      handOffChipFocus();
    }, [showWorkflowChip, handOffChipFocus]);
    const showModelAction = showToolbarAction('model');
    const showCommandAction = showToolbarAction('commands');
    const modelItems = useModelShortcuts(
      onSelectModel ? modelShortcutsKey : undefined,
      availableModels,
      unavailableModels,
      modelRoutes,
    );

    const handleModeSelect = useCallback(
      (modeId: string) => {
        if (modeControlsDisabled || !availableModes.includes(modeId)) return;
        onSelectMode?.(modeId);
        setModeDropdownOpen(false);
        core.focus();
      },
      [availableModes, onSelectMode, core, modeControlsDisabled],
    );

    // The add menu closes before this runs and leaves focus to the caller. The
    // entry is not selectable while mode controls are busy, and the host
    // rejects a toggle that races a mode transition.
    const handlePlanMenuToggle = useCallback(() => {
      if (planControlsDisabled) return;
      onTogglePlan?.();
      core.focus();
    }, [onTogglePlan, core, planControlsDisabled]);

    const handleModelSelect = (modelId: string, source?: 'sheet') => {
      if (
        modelControlsDisabled ||
        choices.busy ||
        modelItems.some((item) => item.id === modelId && item.disabled)
      )
        return;
      if (source === 'sheet' && modelId === currentModel) return;
      void choices.selectModel(modelId);
      if (source !== 'sheet') {
        setModelDropdownOpen(false);
        core.closeSlashMenu();
        core.closeAtMenu();
        core.focus();
      }
    };
    const recent = choices.recent
      .flatMap(({ id, effort }) => {
        const item = modelItems.find(
          (model) => model.id === id && !model.disabled,
        );
        if (!item) return [];
        const channelKey = channelKeyIf(item.channelKey, showModelChannels);
        const label = channelKey
          ? item.label
          : modelItems.some(
                (other) => other.id !== id && other.label === item.label,
              )
            ? id
            : item.label;
        return [
          <button
            type="button"
            key={JSON.stringify([id, effort])}
            className={styles.dropdownItem}
            data-web-shell-recent-model={id}
            aria-label={
              effort === 'none' && !channelKey
                ? `${label} · ${t('reasoning.thinkingOff')}`
                : undefined
            }
            disabled={choices.busy || modelControlsDisabled}
            onClick={() => void choices.selectModel(id, effort)}
          >
            <span className={styles.dropdownItemContent}>
              {channelKey ? (
                <ModelChannel channelKey={channelKey} label={label} />
              ) : (
                <span className={styles.dropdownItemLabel}>{label}</span>
              )}
            </span>
            {effort === 'none' && channelKey && (
              <span className="sr-only">{t('reasoning.thinkingOff')}</span>
            )}
            {effort !== 'none' && (
              <span className="text-muted-foreground">
                {effort === 'default'
                  ? t('reasoning.thinking')
                  : t(`reasoning.effort.${effort}`)}
              </span>
            )}
          </button>,
        ];
      })
      .slice(0, 3);
    const reasoningControls = reasoning && (
      <ComposerReasoningControls
        variant="slider"
        reasoning={reasoning}
        busy={choices.busy || modelControlsDisabled}
        onSelect={
          onSelectReasoningEffort
            ? (value) => choices.selectEffort(value, { dismiss: false })
            : undefined
        }
      />
    );
    const showCancelButton = isRunning && !core.hasContent;
    // While a dictation is active the send intent wins over the stop role:
    // on touch layouts Send is the only submit path, so the button must send
    // (queue) the dictation, not cancel the turn. The separate stop button
    // below stays reachable during dictation, and desktop keeps Escape.
    const stopAffordance = showCancelButton && !voiceActive;
    const showMobileStopButton =
      (isMobile || isSimple) && isRunning && (core.hasContent || voiceActive);
    // Stopping a running agent is unrelated to submit finalization: a voice
    // flush may hold submitPreparing for up to a minute, and the stop buttons
    // must stay usable throughout (mobile/simple have no other composer exit).
    const cancelPreparing = isPreparing || core.pendingImageBatchCount > 0;
    const composerPreparing = cancelPreparing || core.submitPreparing;
    const idle = !core.hasContent && !isRunning && !composerPreparing;
    const continueAction =
      idle && !voiceActive ? props.continueAction : undefined;
    const showPrimaryButton = !idle || voiceActive || Boolean(continueAction);
    const simpleIdle = isSimple && idle;
    const replyQuotes = core.replyQuotes ?? [];
    const simpleEditing =
      isSimple &&
      isMobile &&
      !voiceActive &&
      (mobileFocused ||
        Boolean(core.mobileComposer?.value) ||
        replyQuotes.length > 0);
    const canHold =
      simpleIdle &&
      core.mobileComposer?.value === '' &&
      !mobileFocused &&
      !core.disabled &&
      showVoiceToolbarAction &&
      voiceBridge.voiceAvailable &&
      typeof navigator.mediaDevices?.getUserMedia === 'function' &&
      typeof AudioContext !== 'undefined';
    const press = useSimpleComposerPress(
      canHold,
      voiceTarget?.ownerKey,
      voiceButtonRef,
      focusComposer,
    );
    // With an empty draft during a run the submit button doubles as the Stop
    // control; finalization must not take that affordance away.
    const submitLoading = composerPreparing && !stopAffordance;

    const {
      searchMode,
      searchQuery,
      searchMatches,
      searchItems,
      canManageHistory,
      searchActiveIndex,
      searchInputRef,
      searchUiRef,
      closeSearch,
      submitSearchMatch,
      restoreSearchMatch,
      toggleHistoryPin,
      deleteHistoryEntry,
      handleSearchKeyDown,
      handleSearchInput,
      handleSearchCompositionEnd,
    } = core.searchState;

    // The panel opens upward from the composer; a soft keyboard can leave less
    // room above it than the panel needs, which would slide the search box
    // under the header. Prefer opening below a top-pinned mobile composer
    // before falling back to overlap. The custom properties are
    // written straight to the panel node: they change on every frame the
    // composer moves, and publishing them through state would re-render the
    // whole composer each time.
    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!searchMode || !container) return undefined;
      // The panel is rendered in the same commit, so its ref is already
      // populated; capture the node because the panel never unmounts while
      // searchMode stays true.
      const panel = searchUiRef.current;
      if (!panel) return undefined;
      let frame: number | null = null;
      const update = () => {
        const rect = container.getBoundingClientRect();
        const bounds = popoverVerticalBounds(container);
        const room = rect.top - bounds.top - 8;
        // The panel's height is content-driven — with no matches it is just
        // the search bar — so measure it instead of always charging the
        // minimum height. jsdom reports 0, hence the fallback.
        const panelHeight = panel.offsetHeight || POPOVER_MIN_HEIGHT;
        const below = bounds.bottom - rect.bottom - 8;
        const openBelow =
          isMobile && room < panelHeight && below >= panelHeight;
        panel.toggleAttribute('data-open-below', openBelow);
        panel.style.setProperty(
          '--chat-editor-search-room',
          `${openBelow ? below : Math.max(panelHeight, room)}px`,
        );
        panel.style.setProperty(
          '--chat-editor-search-shift',
          `${Math.max(0, panelHeight - room)}px`,
        );
      };
      const scheduleUpdate = () => {
        if (frame !== null) return;
        frame = window.requestAnimationFrame(() => {
          frame = null;
          update();
        });
      };
      update();
      const resizeObserver = new ResizeObserver(scheduleUpdate);
      resizeObserver.observe(container);
      // The panel is absolutely positioned, so a change in match count does
      // not resize the container; observe it directly to re-fit.
      resizeObserver.observe(panel);
      const viewport = window.visualViewport;
      viewport?.addEventListener('resize', scheduleUpdate);
      viewport?.addEventListener('scroll', scheduleUpdate);
      window.addEventListener('resize', scheduleUpdate);
      window.addEventListener('scroll', scheduleUpdate, true);
      return () => {
        if (frame !== null) window.cancelAnimationFrame(frame);
        resizeObserver.disconnect();
        viewport?.removeEventListener('resize', scheduleUpdate);
        viewport?.removeEventListener('scroll', scheduleUpdate);
        window.removeEventListener('resize', scheduleUpdate);
        window.removeEventListener('scroll', scheduleUpdate, true);
      };
    }, [isMobile, searchMode, searchUiRef]);

    const renderComposerTagContent = (tag: WebShellComposerTag) => {
      const custom = renderComposerTag?.({
        tag,
        placement: 'composer',
        readonly: false,
      });
      if (custom !== undefined && custom !== null) {
        return custom;
      }
      const rawTagLabel = getComposerTagLabel(tag);
      const tagValue = getComposerTagValue(tag);
      const tagLabel = tag.kind ? '' : rawTagLabel;
      const iconUrl =
        tag.icon ?? getComposerTagIconUrl(tag.kind, composerTagIcons);
      const safeIconUrl =
        iconUrl &&
        (isBuiltinComposerTagIconUrl(iconUrl) || isSafeImageSrc(iconUrl))
          ? iconUrl
          : undefined;
      if (!tagLabel && !tagValue) {
        return <span className={styles.tagLabel}>{tag.id}</span>;
      }
      return (
        <>
          {isPreviewableFileComposerTag(tag) &&
          !tag.icon &&
          safeIconUrl === getComposerTagIconUrl('file') ? (
            <FileTypeIcon
              name={tagValue}
              size={16}
              className={styles.fileTagIcon}
              aria-hidden="true"
            />
          ) : safeIconUrl ? (
            <span
              className={styles.tagIcon}
              style={cssUrlVar('--composer-tag-icon-url', safeIconUrl)}
              aria-hidden="true"
            />
          ) : null}
          {tagLabel && <span className={styles.tagLabel}>{tagLabel}</span>}
          {tagValue && <span className={styles.tagValue}>{tagValue}</span>}
        </>
      );
    };

    // Mode display label
    const modeLabel = getModeLabel(currentMode, t);
    const planLabel = t('mode.label.plan');
    const planTooltip = planMode
      ? t('plan.toggle.off', { mode: modeLabel })
      : t('plan.toggle.on');

    const currentModelLabel = currentModel
      ? (availableModels.find((model) => model.id === currentModel)?.label ??
        (currentModel.startsWith('qwen-route:')
          ? ''
          : getModelDisplayName(currentModel)))
      : '';
    const { modelLabel, modelLabelReady } = resolveToolbarModelLabel({
      currentModelLabel: onConnectModel
        ? t('auth.connectModel')
        : currentModelLabel,
      lastConfirmedModelLabel,
    });
    const effortLabel = !reasoning?.enabled
      ? t('reasoning.thinkingOff')
      : reasoning.efforts.length > 0 &&
          reasoning.effort !== 'none' &&
          reasoning.effort !== 'default'
        ? t(`reasoning.effort.${reasoning.effort}`)
        : t('reasoning.thinking');
    const modelChipLabel = reasoning
      ? `${modelLabel} · ${effortLabel}`
      : modelLabel;
    const normalizedModelChipLabel = modelChipLabel.endsWith(' · ')
      ? modelLabel
      : modelChipLabel;
    const selectedWorkspace = workspaces?.find((entry) =>
      selectedWorkspaceCwd ? entry.cwd === selectedWorkspaceCwd : entry.primary,
    );
    const selectedWorkspaceLabel = selectedWorkspace?.label ?? '';
    const workspaceSelectVisible = Boolean(
      workspaces &&
        onSelectWorkspace &&
        showToolbarAction('workspace') &&
        (workspaceSelectorAlwaysVisible ||
          workspaceMenuItems ||
          workspaces.length > 1 ||
          scratchWorkspaceSupported ||
          existingFolderWorkspaceSupported ||
          (standaloneTargetSupported && onSelectStandaloneTarget)),
    );
    const workspaceIndicatorVisible = Boolean(
      workspaceName && showToolbarAction('workspace'),
    );
    const hasGitBranchControl =
      Boolean(gitModeIntent && onGitModeIntentChange) ||
      Boolean(BranchPickerPopoverComponent);
    const gitBranchVisible = Boolean(
      gitBranch && showToolbarAction('gitBranch') && hasGitBranchControl,
    );
    // Both chips say where the prompt goes rather than how it runs, so a caller
    // can move them out of the toolbar without touching their availability.
    const workspaceChipInToolbar =
      workspaceSelectVisible && contextChipPlacement === 'toolbar';
    const gitChipInToolbar =
      gitBranchVisible &&
      contextChipPlacement !== 'below' &&
      contextChipPlacement !== 'external';
    const contextRowVisible =
      contextChipPlacement === 'below' &&
      (workspaceSelectVisible ||
        gitBranchVisible ||
        Boolean(gitContextControl));

    useLayoutEffect(() => {
      if (!currentModel && availableModels.length === 0) {
        setLastConfirmedModelLabel('');
      } else if (
        currentModelLabel &&
        currentModelLabel !== lastConfirmedModelLabel
      ) {
        setLastConfirmedModelLabel(currentModelLabel);
      }
    }, [
      currentModel,
      availableModels.length,
      currentModelLabel,
      lastConfirmedModelLabel,
    ]);

    const showWorkspaceSelectLabel =
      isMobile || toolbarLabelVisibility.workspaceSelect;
    const showWorkspaceLabel = isMobile || toolbarLabelVisibility.workspace;
    const showGitBranchLabel = isMobile || toolbarLabelVisibility.gitBranch;
    const showGitBranchDetails =
      isMobile ||
      (showGitBranchLabel && toolbarLabelVisibility.gitBranchDetails);
    // One renderer per chip so the toolbar, the row under the composer, and the
    // mobile row share them: the toolbar drops a label when its width budget is
    // tight, while the rows have a budget of their own and always keep it.
    const renderWorkspaceSelector = (compact: boolean, paired = false) =>
      workspaces && onSelectWorkspace ? (
        <WorkspaceSelector
          workspaces={workspaces}
          selectedWorkspaceCwd={selectedWorkspaceCwd}
          disabled={workspaceSelectionDisabled}
          busy={workspaceMutationBusy}
          alwaysVisible={workspaceSelectorAlwaysVisible}
          menuItems={workspaceMenuItems}
          scratchSupported={scratchWorkspaceSupported}
          existingFolderSupported={existingFolderWorkspaceSupported}
          standaloneSupported={standaloneTargetSupported}
          selectedStandalone={selectedStandaloneTarget}
          className={`${styles.toolBtn} ${styles.workspaceSelectTrigger} ${
            compact ? styles.workspaceSelectTriggerCompact : ''
          }${paired ? ` ${styles.workspaceSelectTriggerPaired}` : ''}`}
          onSelectWorkspace={onSelectWorkspace}
          onSelectHostedWorkspace={onSelectHostedWorkspace}
          contentSide={core.mobileComposer ? 'bottom' : 'top'}
          onSelectStandalone={onSelectStandaloneTarget}
          onCreateScratch={onCreateScratchWorkspace ?? (() => {})}
          onOpenExistingFolder={onOpenExistingWorkspace ?? (() => {})}
          open={activeContextMenu === 'workspace'}
          onOpenChange={(open) => setContextMenuOpen('workspace', open)}
          newWorkspaceOpen={workspaceNewSubOpen}
          onNewWorkspaceOpenChange={setWorkspaceNewSubOpen}
        />
      ) : null;
    const renderGitBranchChip = (compact: boolean, showDetails = true) =>
      gitBranch ? (
        gitModeIntent && onGitModeIntentChange ? (
          <GitModePopover
            branch={gitBranch}
            status={gitStatus}
            compact={compact}
            showDetails={showDetails}
            intent={gitModeIntent}
            onIntentChange={onGitModeIntentChange}
            worktreeRoot={gitWorktreeRoot}
            open={activeContextMenu === 'git'}
            onOpenChange={(open) => setContextMenuOpen('git', open)}
            draft={gitModeDraft}
            onDraftChange={setGitModeDraft}
          />
        ) : BranchPickerPopoverComponent ? (
          <BranchPickerPopoverComponent
            open={activeContextMenu === 'branch'}
            onOpenChange={(open) => setContextMenuOpen('branch', open)}
            preservedStateRef={branchPickerPreservedStateRef}
            workspaceCwd={selectedWorkspace?.cwd ?? ''}
            gitCwd={gitCwd}
            gitSessionId={gitCwd ? sessionId : undefined}
            status={gitStatus}
            onOpenDiff={onOpenGitDiff}
            onOpenCommit={onOpenCommit}
            onOpenWorktrees={onOpenWorktrees}
            onOpenLog={onOpenLog}
            onOpenPrs={onOpenPrs}
            onCreateWorktreeBranch={onCreateWorktreeBranch}
            onHandoff={onHandoff}
          >
            <button
              type="button"
              className={styles.gitBranchChipButton}
              data-web-shell-context-picker-trigger
              data-web-shell-git-branch-wrap
              data-web-shell-git-branch-builtin
              aria-label={gitBranchAriaLabel(gitBranch, gitStatus, t)}
              {...touchDownGuard}
            >
              <GitBranchIndicator
                branch={gitBranch}
                status={gitStatus}
                compact={compact}
                showDetails={showDetails}
                worktree={gitWorktree}
              />
            </button>
          </BranchPickerPopoverComponent>
        ) : null
      ) : null;
    const renderGitBranchMeasure = (
      compact: boolean,
      showDetails: boolean,
      measureKey: string,
    ) => {
      if (!gitBranch) return null;
      if (gitModeIntent && onGitModeIntentChange) {
        const isBranch = gitModeIntent.mode === 'branch';
        const isWorktree = gitModeIntent.mode === 'worktree';
        const label = isBranch
          ? `→ ${gitModeIntent.name}`
          : isWorktree
            ? t('gitMode.worktree')
            : gitBranch;
        return (
          <span
            data-toolbar-measure={measureKey}
            className={popoverStyles.wrap}
          >
            <span
              className={`${popoverStyles.chip} ${isBranch ? popoverStyles.chipBranch : ''} ${isWorktree ? popoverStyles.chipWorktree : ''} ${compact ? popoverStyles.chipCompact : ''}`}
            >
              <GitBranchChipContent
                branch={label}
                status={gitStatus}
                compact={compact}
                showDetails={showDetails}
                worktree={isWorktree}
              />
              <svg
                className={popoverStyles.chevron}
                viewBox="0 1 16 16"
                fill="currentColor"
                width={9}
                height={9}
                aria-hidden="true"
              >
                <path d="M4.427 7.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 7H4.604a.25.25 0 0 0-.177.427Z" />
              </svg>
            </span>
            {(isBranch || isWorktree) && (
              <span className={popoverStyles.clearBtn}>✕</span>
            )}
          </span>
        );
      }
      return (
        <span
          data-toolbar-measure={measureKey}
          className={`${styles.gitBranchChip} ${
            compact ? styles.gitBranchChipCompact : ''
          }`}
        >
          <GitBranchChipContent
            branch={gitBranch}
            status={gitStatus}
            compact={compact}
            showDetails={showDetails}
            worktree={gitWorktree}
          />
        </span>
      );
    };
    const mobileVoiceActive = isMobile && voiceActive;
    const workspaceContextAvailable =
      !isSimple &&
      !mobileVoiceActive &&
      workspaceSelectVisible &&
      contextChipPlacement !== 'header' &&
      contextChipPlacement !== 'external';
    const gitModeContextAvailable =
      !isSimple &&
      !mobileVoiceActive &&
      gitBranchVisible &&
      contextChipPlacement !== 'external' &&
      Boolean(gitModeIntent && onGitModeIntentChange);
    const branchPickerContextAvailable =
      !isSimple &&
      !mobileVoiceActive &&
      gitBranchVisible &&
      contextChipPlacement !== 'external' &&
      !(gitModeIntent && onGitModeIntentChange) &&
      Boolean(BranchPickerPopoverComponent);

    useEffect(() => {
      if (activeContextMenu !== 'workspace') setWorkspaceNewSubOpen(false);
      if (activeContextMenu !== 'branch') {
        branchPickerPreservedStateRef.current = null;
      }
      if (
        (activeContextMenu === 'workspace' &&
          contextChipPlacement !== 'external' &&
          !workspaceContextAvailable) ||
        (activeContextMenu === 'git' &&
          contextChipPlacement !== 'external' &&
          !gitModeContextAvailable) ||
        (activeContextMenu === 'branch' && !branchPickerContextAvailable)
      ) {
        setActiveContextMenu(null);
      }
    }, [
      activeContextMenu,
      contextChipPlacement,
      workspaceContextAvailable,
      gitModeContextAvailable,
      branchPickerContextAvailable,
      setActiveContextMenu,
    ]);
    const { mobileLayoutTier, pendingFocusSelectorRef } = useMobileComposerTier(
      {
        containerRef,
        isMobile,
        isSimple,
        mobileVoiceActive,
      },
    );

    const mobileControls = resolveMobileComposerRows({
      controlsRowEnabled: Boolean(mobileControlsRow),
      isMobile,
      isSimple,
      mobileVoiceActive,
      tier: mobileLayoutTier,
      mobileFocused,
      contextMenuOpen: activeContextMenu !== null,
      contextChipPlacement,
      hasWorkspaceContext: workspaceSelectVisible || workspaceIndicatorVisible,
      hasGitContext: gitBranchVisible || Boolean(gitContextControl),
      hasSessionControls:
        showModeAction ||
        showPlanToolbarControl ||
        showWorkflowChip ||
        showWorkflowSwitch ||
        showModelAction,
      modelLabelReady,
      visibility: toolbarLabelVisibility,
    });
    const {
      mobileContextRowVisible,
      mobileBelowContextRowVisible,
      showMobileControlsRow,
    } = mobileControls;
    useRestoreMovedSessionControlFocus({
      containerRef,
      pendingFocusSelectorRef,
      mobileControlsRowRef,
      toolbarLeadingRef,
      showMobileControlsRow,
      mobileLayoutTier,
    });
    // The workspace/Git row lives inside the capped box on wide/medium touch
    // layouts, so its measured height is added back to the cap.
    const mobileContextRowRef = useRef<HTMLDivElement>(null);
    const [mobileContextRowHeight, setMobileContextRowHeight] =
      useState<number>();
    useLayoutEffect(() => {
      const row = mobileContextRowRef.current;
      if (!row) {
        setMobileContextRowHeight(undefined);
        return undefined;
      }
      const update = () => setMobileContextRowHeight(row.offsetHeight);
      update();
      const resizeObserver = new ResizeObserver(update);
      resizeObserver.observe(row);
      return () => resizeObserver.disconnect();
    }, [mobileContextRowVisible]);

    useLayoutEffect(() => {
      if (isSimple || showMobileControlsRow) return undefined;
      const toolbar = toolbarRef.current;
      const toolbarLeading = toolbarLeadingRef.current;
      const toolbarRight = toolbarRightRef.current;
      const measurements = toolbarMeasurementsRef.current;
      if (!toolbar || !toolbarLeading || !toolbarRight || !measurements) {
        return undefined;
      }

      const update = () => {
        const currentVisibility = toolbarLabelVisibilityRef.current;
        const measureWidth = (key: string) =>
          Math.ceil(
            measurements
              .querySelector<HTMLElement>(`[data-toolbar-measure="${key}"]`)
              ?.getBoundingClientRect().width ?? 0,
          );
        const expansionWidth = (id: string) =>
          Math.max(
            0,
            measureWidth(`${id}:expanded`) - measureWidth(`${id}:collapsed`),
          );
        const items = [
          ...(!isMobile && workspaceChipInToolbar
            ? [
                {
                  id: 'workspaceSelect',
                  expansionWidth: expansionWidth('workspaceSelect'),
                },
              ]
            : []),
          ...(!isMobile && workspaceIndicatorVisible
            ? [
                {
                  id: 'workspace',
                  expansionWidth: expansionWidth('workspace'),
                },
              ]
            : []),
          ...(!isMobile && gitChipInToolbar
            ? [
                {
                  id: 'gitBranchDetails',
                  expansionWidth: Math.max(
                    0,
                    measureWidth('gitBranch:expanded') -
                      measureWidth('gitBranch:label'),
                  ),
                },
                {
                  id: 'gitBranch',
                  expansionWidth: Math.max(
                    0,
                    measureWidth('gitBranch:label') -
                      measureWidth('gitBranch:collapsed'),
                  ),
                },
              ]
            : []),
          ...(showModeAction
            ? [{ id: 'mode', expansionWidth: expansionWidth('mode') }]
            : []),
          ...(showPlanToolbarControl
            ? [{ id: 'plan', expansionWidth: expansionWidth('plan') }]
            : []),
          ...(showWorkflowChip || showWorkflowSwitch
            ? [{ id: 'workflow', expansionWidth: expansionWidth('workflow') }]
            : []),
          ...(showModelAction
            ? [
                {
                  id: 'model',
                  expansionWidth: expansionWidth('model'),
                  ready: modelLabelReady,
                },
              ]
            : []),
        ];
        const currentExpansionWidth = items.reduce(
          (total, item) =>
            total +
            (currentVisibility[item.id as keyof typeof currentVisibility]
              ? item.expansionWidth
              : 0),
          0,
        );
        const currentLeadingWidth = toolbarLeading.scrollWidth;
        const gap = Math.ceil(
          Number.parseFloat(getComputedStyle(toolbar).columnGap) || 0,
        );
        const toolbarWidth = Math.floor(toolbar.getBoundingClientRect().width);
        const rightGap =
          Number.parseFloat(getComputedStyle(toolbarRight).columnGap) || 0;
        const { labelBudget, mobileLiveTriggerFits: nextMobileLiveFits } =
          measureMobileLiveToolbarBudget({
            toolbarWidth,
            leadingWidth: currentLeadingWidth,
            currentExpansionWidth,
            gap,
            toolbarRight,
            rightGap,
            toggle: widthToggleRef.current,
            isMobile,
            showAddMenuAction: Boolean(showAddMenuAction),
            mobileVoiceActive,
            liveVoiceSupported: voiceBridge.liveVoiceSupported,
            liveInlineAllowed:
              voiceBridge.liveVoiceSupported &&
              (!showPrimaryButton || voiceBridge.liveVoiceActive),
          });
        const itemVisibility = getToolbarItemVisibilityWithHysteresis({
          availableWidth: labelBudget,
          items,
          currentVisibility,
          // Aggregate scrollWidth can differ from the sum of individually
          // rounded replicas by one pixel per item. Apply that slack only when
          // expanding so a collapsed/expanded pair cannot form a two-cycle.
          expansionMargin: items.length,
        });
        // Give labels first use of the remaining space so the desktop width
        // toggle cannot evict them.
        const nextExpansionWidth = items.reduce(
          (total, item) =>
            total + (itemVisibility[item.id] ? item.expansionWidth : 0),
          0,
        );
        setWidthToggleFits(labelBudget - nextExpansionWidth >= 50);
        setMobileLiveTriggerFits(nextMobileLiveFits);
        const next = {
          workspaceSelect: itemVisibility.workspaceSelect ?? false,
          workspace: itemVisibility.workspace ?? false,
          gitBranchDetails: itemVisibility.gitBranchDetails ?? false,
          gitBranch: itemVisibility.gitBranch ?? false,
          mode: itemVisibility.mode ?? false,
          plan: itemVisibility.plan ?? false,
          workflow: itemVisibility.workflow ?? false,
          model: itemVisibility.model ?? false,
        };
        const unchanged = Object.keys(next).every(
          (key) =>
            currentVisibility[key as keyof typeof currentVisibility] ===
            next[key as keyof typeof next],
        );
        if (unchanged) return;
        toolbarLabelVisibilityRef.current = next;
        setToolbarLabelVisibility(next);
      };

      update();
      const resizeObserver = new ResizeObserver(update);
      resizeObserver.observe(toolbar);
      resizeObserver.observe(toolbarRight);
      for (const child of measurements.children) {
        resizeObserver.observe(child);
      }
      const customToolbarRoots = [
        toolbarStartRef.current,
        toolbarEndRef.current,
        toolbarRightCustomRef.current,
      ].filter((element): element is HTMLDivElement => element !== null);
      const observeCustomToolbarContent = () => {
        for (const root of customToolbarRoots) {
          resizeObserver.observe(root);
          for (const child of root.children) {
            resizeObserver.observe(child);
          }
        }
      };
      observeCustomToolbarContent();
      const mutationObserver = new MutationObserver(() => {
        observeCustomToolbarContent();
        // Re-measure after layout without forcing sync reflow per mutation.
        resizeObserver.unobserve(toolbar);
        resizeObserver.observe(toolbar);
      });
      for (const root of customToolbarRoots) {
        mutationObserver.observe(root, {
          attributes: true,
          characterData: true,
          childList: true,
          subtree: true,
        });
      }
      return () => {
        mutationObserver.disconnect();
        resizeObserver.disconnect();
      };
    }, [
      ToolbarEnd,
      ToolbarRight,
      ToolbarStart,
      gitBranch,
      gitChipInToolbar,
      gitModeIntent,
      gitWorktreeRoot,
      gitStatus,
      voiceActive,
      mobileVoiceActive,
      showMobileStopButton,
      showPrimaryButton,
      voiceBridge.liveVoiceSupported,
      voiceBridge.liveVoiceActive,
      modelLabelReady,
      isSimple,
      isMobile,
      showMobileControlsRow,
      modeLabel,
      planLabel,
      normalizedModelChipLabel,
      sessionName,
      showAddMenuAction,
      showModelAction,
      showModeAction,
      showPlanToolbarControl,
      showWorkflowChip,
      showWorkflowSwitch,
      workspaceChipInToolbar,
      workspaceIndicatorVisible,
      workspaceName,
      selectedWorkspaceLabel,
    ]);

    // One renderer per chip so the toolbar, the row under the composer, and the
    // mobile row share them. `inToolbar` also picks the visibility gate: a
    // placement that takes a chip out of the toolbar must not leave the toolbar
    // rendering it as well.
    const workspaceControls = (
      inToolbar: boolean,
      options?: { compactGit?: boolean; includeWorkspace?: boolean },
    ) => {
      const includeWorkspace = options?.includeWorkspace ?? true;
      const indicatorName =
        includeWorkspace && workspaceIndicatorVisible
          ? workspaceName
          : undefined;
      const paired =
        Boolean(indicatorName) ||
        ((inToolbar ? gitChipInToolbar : gitBranchVisible) &&
          Boolean(gitBranch && hasGitBranchControl)) ||
        Boolean(!inToolbar && gitContextControl);
      return (
        <>
          {includeWorkspace &&
            (inToolbar ? workspaceChipInToolbar : workspaceSelectVisible) &&
            renderWorkspaceSelector(
              inToolbar && !showWorkspaceSelectLabel,
              paired,
            )}
          {indicatorName && (
            <WorkspaceIndicator
              name={indicatorName}
              title={workspaceTitle ?? indicatorName}
              color={workspaceColor}
              compact={!showWorkspaceLabel}
              ariaLabel={t('workspace.paneLabel', {
                name: indicatorName,
              })}
            />
          )}
          {(inToolbar ? gitChipInToolbar : gitBranchVisible) &&
            renderGitBranchChip(
              options?.compactGit ?? (inToolbar && !showGitBranchLabel),
              inToolbar ? showGitBranchDetails : true,
            )}
          {!inToolbar && gitContextControl}
        </>
      );
    };

    const renderAddMenu = () =>
      (showAddMenuAction ||
        (isMobile &&
          !hostOwnsAddMenu &&
          showCommandAction &&
          !core.shellMode)) && (
        <AddMenu
          simpleMode={isSimple}
          onOpenChange={(open) => {
            if (open) {
              core.closeSlashMenu();
              if (isMobile) core.closeAtMenu();
            }
          }}
          key={JSON.stringify([
            addMenuScopeKey ?? sessionId,
            addMenuScopeKey === undefined ? atWorkspaceCwd : undefined,
            Boolean(disabled),
          ])}
          disabled={disabled}
          commandsOnly={!showAddMenuAction}
          onHistory={!isMobile ? core.searchState.openHistorySearch : undefined}
          mobileActions={
            isMobile
              ? {
                  commands,
                  categoryOrder: slashCommandCategoryOrder,
                  onHistory: core.searchState.openHistorySearch,
                  onToggleShell: () => {
                    core.toggleShellMode();
                    core.focus();
                  },
                  shellMode: core.shellMode,
                  shellEnabled: shellModeEnabled,
                  onLiveVoice: voiceBridge.onMobileLiveVoice,
                  onPrepareLiveVoice: voiceBridge.onPrepareMobileLiveVoice,
                }
              : undefined
          }
          availabilityKey={JSON.stringify([
            core.workspaceActionsRef.current?.scopeKey,
            fileUploadEnabled === false,
            attachmentsEnabled,
            uploadEnabled,
            Boolean(
              core.workspaceActionsRef.current?.globWorkspace ??
                core.workspaceActionsRef.current?.listDirectory,
            ),
            Boolean(core.workspaceActionsRef.current?.loadExtensionsStatus),
            Boolean(core.workspaceActionsRef.current?.loadMcpStatus),
            Boolean(core.workspaceActionsRef.current?.listSessionReferences),
            Boolean(onSkillsOpenChange) || Boolean(skills?.length),
          ])}
          workspaceClient={uploadWorkspace?.client}
          addFileAvailable={attachmentsEnabled}
          imagesOnly={attachmentsEnabled && !textAttachmentsEnabled}
          uploadAvailable={uploadEnabled}
          uploadLimit={maxUploadBytes}
          onAddFiles={handleAddMenuFiles}
          onFilePickerCancel={focusComposer}
          onInsertReference={handleAddMenuInsertReference}
          onPrependSkill={handleAddMenuPrependSkill}
          getWorkspaceActions={getAddMenuWorkspaceActions}
          skills={skills ?? []}
          onSkillsOpenChange={
            onSkillsOpenChange ? setSkillSubmenuOpen : undefined
          }
          skillsLoading={skillsLoading}
          skillsLoadError={skillsLoadError}
          skillsLoaded={skillsLoaded}
          workflow={
            showWorkflowInAddMenu
              ? {
                  workflowMode,
                  workflowModeStatus,
                  workflowModePending,
                  onWorkflowModeChange,
                }
              : undefined
          }
          btw={
            !isSimple && btwEnabled && !core.shellMode
              ? {
                  onSelect: handleAddMenuBtw,
                  disabledReason:
                    core.handle.hasAttachments() ||
                    core.pendingImageBatchCount > 0
                      ? t('composerAdd.btw.textOnly')
                      : isPreparing
                        ? t('common.loading')
                        : undefined,
                }
              : undefined
          }
          plan={
            showPlanInAddMenu
              ? {
                  checked: planMode,
                  disabled: planControlsDisabled,
                  onToggle: handlePlanMenuToggle,
                }
              : undefined
          }
          shell={
            shellModeEnabled
              ? {
                  active: core.shellMode,
                  onToggle: () => core.toggleShellMode(),
                }
              : undefined
          }
        />
      );

    const showModeLabel = !showMobileControlsRow && toolbarLabelVisibility.mode;
    const sessionControls = (
      <>
        {showModeAction && (
          <div
            className={`${styles.dropdownWrapper} ${
              showModeLabel ? '' : styles.dropdownWrapperCompact
            }`}
            onFocus={(event) => {
              modeControlHadFocusRef.current = true;
              if (event.target instanceof HTMLElement) {
                modeControlFocusedElementRef.current = event.target;
              }
            }}
            onBlur={(event) => {
              // A blur that lands nowhere is the browser dropping a
              // disabled or unmounted control's focus to the body —
              // the loss the handoff above exists to catch.
              if (event.relatedTarget instanceof HTMLElement) {
                modeControlHadFocusRef.current = false;
                modeControlFocusedElementRef.current = null;
              }
            }}
          >
            <ToolbarPopover
              compact={compactOverlays}
              modePopover
              open={modeDropdownOpen && !modeControlGone}
              items={modeItems}
              activeId={currentMode}
              onOpenChange={(open) => {
                setModeDropdownOpen(open);
                if (open) {
                  closePickers();
                }
              }}
              onSelect={handleModeSelect}
              onSelectCloseAutoFocus={core.focus}
              tooltip={modeLabel}
              trigger={
                <button
                  className={`${styles.toolBtn} ${styles.modeToolBtn} ${
                    showModeLabel ? '' : styles.toolBtnCompact
                  } ${currentMode === 'yolo' ? styles.modeToolBtnDanger : ''}`}
                  data-web-shell-mode-button
                  {...touchDownGuard}
                  disabled={modeControlGone}
                  data-web-shell-toolbar-popover-trigger
                  onClick={(e) => {
                    e.stopPropagation();
                    core.closeSlashMenu();
                    core.closeAtMenu();
                  }}
                  aria-label={t('status.mode')}
                  aria-description={modeLabel}
                >
                  <ApprovalModeContent
                    mode={currentMode}
                    label={showModeLabel ? modeLabel : undefined}
                  />
                </button>
              }
            />
          </div>
        )}
        {showPlanChip && (
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={`${styles.toolBtn} ${styles.planChip}`}
                  data-web-shell-plan-control
                  data-web-shell-plan-button
                  {...touchDownGuard}
                  data-web-shell-plan-chip
                  data-labelled={mobileControls.showPlanLabel ? '' : undefined}
                  // Always true, since the chip renders only while
                  // Plan is on; it is what tells a host reading
                  // these hooks that the control is pressed.
                  aria-pressed={planMode}
                  aria-label={planLabel}
                  aria-describedby={planDescriptionId}
                  // Not the native attribute: both hosts go busy
                  // inside the chip's own click, and a focused button
                  // that becomes disabled loses focus to the body
                  // there and then.
                  aria-disabled={planControlsDisabled || undefined}
                  onFocus={() => {
                    planChipHadFocusRef.current = true;
                  }}
                  onBlur={() => {
                    planChipHadFocusRef.current = false;
                  }}
                  onClick={() => {
                    // Inert while busy; the click still reaches the
                    // composer surface, as one on a bare part of the
                    // toolbar would.
                    if (planControlsDisabled) return;
                    onTogglePlan?.();
                    // The chip unmounts once Plan is off, so it
                    // hands focus on rather than dropping it to the
                    // body. The composer surface this click also
                    // reaches would focus too; asking here does not
                    // leave the handoff to that. Propagation is left
                    // alone so the surface still closes the
                    // permission and model menus and the touch
                    // quick actions, as it did for the switch this
                    // replaces.
                    core.focus();
                  }}
                >
                  {/* The close mark shares the icon slot and takes
                        it over on hover or keyboard focus, so a
                        mouse user sees no × at rest and the chip
                        keeps its width when the mark appears. */}
                  <span
                    className={`${styles.toolBtnModeIcon} ${styles.planChipIcon}`}
                  >
                    <ModeIcon mode="plan" />
                    <span className={styles.planChipClose} aria-hidden="true">
                      <XIcon size={12} strokeWidth={2} />
                    </span>
                  </span>
                  {mobileControls.showPlanLabel && (
                    <span className={styles.toolBtnText}>{planLabel}</span>
                  )}
                </button>
              </TooltipTrigger>
              <span id={planDescriptionId} className="sr-only">
                {planTooltip}
              </span>
              <TooltipContent side="top">{planTooltip}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
        {showWorkflowChip && workflowControl && (
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={`${styles.toolBtn} ${styles.planChip} ${styles.workflowChip}`}
                  data-web-shell-workflow-chip
                  {...touchDownGuard}
                  data-workflow-state={workflowControl.status}
                  data-unavailable={workflowChipUnavailable ? '' : undefined}
                  data-labelled={
                    mobileControls.showWorkflowLabel ? '' : undefined
                  }
                  aria-pressed
                  aria-label={workflowControl.messages.label}
                  aria-describedby={workflowChipDescriptionId}
                  aria-busy={workflowControl.pending || undefined}
                  // Not the native attribute, so focus survives the
                  // pending write the chip's own click starts.
                  aria-disabled={workflowControl.disabled || undefined}
                  onFocus={() => {
                    workflowChipHadFocusRef.current = true;
                  }}
                  onBlur={() => {
                    workflowChipHadFocusRef.current = false;
                  }}
                  onClick={() => {
                    if (workflowControl.disabled) return;
                    onWorkflowModeChange?.(false);
                  }}
                >
                  <span
                    className={`${styles.toolBtnModeIcon} ${styles.planChipIcon}`}
                  >
                    <GitBranchIcon />
                    <span className={styles.planChipClose} aria-hidden="true">
                      <XIcon size={12} strokeWidth={2} />
                    </span>
                  </span>
                  {mobileControls.showWorkflowLabel && (
                    <span className={styles.toolBtnText}>
                      {t('workflow.title')}
                    </span>
                  )}
                </button>
              </TooltipTrigger>
              <span id={workflowChipDescriptionId} className="sr-only">
                {workflowChipTooltip}
              </span>
              <TooltipContent side="top">{workflowChipTooltip}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
        {showWorkflowSwitch && workflowControl && (
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <label
                  className={`${styles.toolBtn} ${styles.planControl}`}
                  data-web-shell-workflow-switch
                  data-workflow-state={workflowControl.status}
                  data-disabled={workflowControl.disabled ? '' : undefined}
                >
                  {mobileControls.showWorkflowLabel ? (
                    <span className={styles.toolBtnText}>
                      {t('workflow.title')}
                    </span>
                  ) : (
                    <span className={styles.toolBtnModeIcon}>
                      <GitBranchIcon />
                    </span>
                  )}
                  <Switch
                    size="sm"
                    className="after:inset-x-0"
                    aria-label={workflowControl.messages.label}
                    aria-describedby={workflowSwitchDescriptionId}
                    checked={Boolean(workflowControl.mode?.requested)}
                    disabled={workflowControl.disabled}
                    onCheckedChange={(next) => onWorkflowModeChange?.(next)}
                  />
                </label>
              </TooltipTrigger>
              <span id={workflowSwitchDescriptionId} className="sr-only">
                {workflowControl.description}
              </span>
              <TooltipContent side="top">
                {workflowControl.description}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
        {showPlanSwitch && (
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <label
                  className={`${styles.toolBtn} ${styles.planControl}`}
                  data-web-shell-plan-control
                  data-disabled={planControlsDisabled ? '' : undefined}
                >
                  {mobileControls.showPlanLabel ? (
                    <span className={styles.toolBtnText}>{planLabel}</span>
                  ) : (
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode="plan" />
                    </span>
                  )}
                  <Switch
                    size="sm"
                    className="after:inset-x-0"
                    data-web-shell-plan-button
                    {...touchDownGuard}
                    aria-label={planLabel}
                    aria-describedby={planDescriptionId}
                    checked={planMode}
                    disabled={planControlsDisabled}
                    onCheckedChange={onTogglePlan}
                  />
                </label>
              </TooltipTrigger>
              <span id={planDescriptionId} className="sr-only">
                {planTooltip}
              </span>
              <TooltipContent side="top">{planTooltip}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
        {showModelAction && (
          <div
            className={`${styles.dropdownWrapper} ${
              mobileControls.showModelLabel ? '' : styles.dropdownWrapperCompact
            }`}
          >
            <ToolbarPopover
              compact={compactOverlays}
              hover={hover.model}
              open={modelDropdownOpen}
              items={modelItems}
              modelRefresh={modelRefresh}
              modelHealthById={modelHealthById}
              onConnectModel={onConnectModel}
              activeId={currentModel}
              onOpenChange={(open) => {
                setModelDropdownOpen(open);
                if (open) {
                  setModeDropdownOpen(false);
                  void modelRefresh?.refresh?.();
                }
              }}
              onSelect={handleModelSelect}
              itemTooltipMount={mountUnavailableModelTooltip}
              modelPicker={modelPicker}
              pickerContext={pickerContext}
              tooltip={(() => {
                const baseTooltip = buildModelTriggerTooltip(
                  modelLabel,
                  modelHealthById?.get(currentModel),
                  language,
                );
                return modelPolicyHint
                  ? `${baseTooltip}\n${modelPolicyHint}`
                  : baseTooltip;
              })()}
              recentChoices={recent.length > 0 ? recent : null}
              reasoningControls={reasoningControls}
              currentReasoning={reasoning}
              effortBusy={choices.busy || modelControlsDisabled}
              onSelectEffort={
                onSelectReasoningEffort
                  ? (modelId, value) => choices.selectModel(modelId, value)
                  : undefined
              }
              trigger={
                <ModelTriggerButton
                  className={`${styles.toolBtn} ${styles.modelToolBtn} ${
                    mobileControls.showModelLabel ? '' : styles.toolBtnCompact
                  }`}
                  {...hover.model.trigger}
                  {...touchDownGuard}
                  disabled={modelControlsDisabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (hover.model.pinOnClick(e)) {
                      void modelRefresh?.refresh?.();
                    }
                    core.closeSlashMenu();
                    core.closeAtMenu();
                  }}
                  ariaLabel={`${t('model.select')}: ${normalizedModelChipLabel}`}
                  chipLabel={normalizedModelChipLabel}
                  displayText={normalizedModelChipLabel}
                  showModelLabel={mobileControls.showModelLabel}
                  icon={<ModelIcon />}
                  health={modelHealthById?.get(currentModel)}
                  language={language}
                  policyHint={modelPolicyHint}
                />
              }
            />
          </div>
        )}
      </>
    );

    const toolbarLeading = (
      <div
        ref={toolbarLeadingRef}
        className={styles.toolbarLeading}
        data-web-shell-toolbar-leading
      >
        {ToolbarStart && (
          <div ref={toolbarStartRef} className={styles.toolbarStart}>
            <ToolbarStart
              disabled={disabled}
              isRunning={isRunning}
              currentMode={currentMode}
              currentModel={currentModel}
              sessionName={sessionName}
            />
          </div>
        )}
        <div className={styles.toolbarLeft}>
          {renderAddMenu()}
          {!isMobile && workspaceControls(true)}
          {!showMobileControlsRow && sessionControls}
          {ToolbarEnd && (
            <div ref={toolbarEndRef} className={styles.toolbarEnd}>
              <ToolbarEnd
                disabled={disabled}
                isRunning={isRunning}
                currentMode={currentMode}
                currentModel={currentModel}
                sessionName={sessionName}
              />
            </div>
          )}
        </div>
      </div>
    );

    const contextUsageRing = showToolbarAction('contextUsage') &&
      (contextUsageAlwaysVisible ||
        knownContextUsage ||
        Boolean(contextUsageControls?.compressing)) && (
        <ContextUsagePopover
          key={sessionId}
          tokenCount={tokenCount}
          contextWindow={contextWindow}
          known={contextUsageKnown}
          controls={contextUsageControls}
          onOpenDetails={onOpenContextUsage}
          onShowSnapshot={contextRingHint ? onShowContextUsage : undefined}
        >
          <ContextUsageRingButton
            className={styles.toolBtn}
            pct={knownContextUsage ? (tokenCount / contextWindow) * 100 : 0}
            known={knownContextUsage}
            compressing={contextUsageControls?.compressing}
            resultKind={contextUsageControls?.result?.kind}
            onClick={(e) => e.stopPropagation()}
            disabled={
              !contextRingAction && !knownContextUsage && !contextUsageControls
            }
          />
        </ContextUsagePopover>
      );
    const showSimpleContextUsageRing =
      isSimple &&
      !mobileVoiceActive &&
      (Boolean(contextUsageControls?.compressing) ||
        (knownContextUsage &&
          isComposerCompressionHighWatermarkUsage(tokenCount, contextWindow)));

    const toolbarSecondary = (
      <>
        {ToolbarRight && (
          <div
            ref={toolbarRightCustomRef}
            className={styles.toolbarRightCustom}
            data-hide-during-mobile-voice
          >
            <ToolbarRight
              disabled={disabled}
              isRunning={isRunning}
              currentMode={currentMode}
              currentModel={currentModel}
              sessionName={sessionName}
            />
          </div>
        )}
        {!isMobile &&
          showChatWidthToggle &&
          widthToggleFits &&
          showToolbarAction('widthMode') && (
            <button
              ref={widthToggleRef}
              className={`${styles.toolBtn} ${styles.widthModeBtn}`}
              data-hide-during-mobile-voice
              onClick={(e) => {
                e.stopPropagation();
                onChatWidthModeChange?.(
                  chatWidthMode === 'wide' ? '1000' : 'wide',
                );
              }}
              disabled={!onChatWidthModeChange}
              aria-label={
                chatWidthMode === 'wide'
                  ? t('settings.option.ui.chatWidth.1000')
                  : t('settings.option.ui.chatWidth.wide')
              }
              title={
                chatWidthMode === 'wide'
                  ? t('settings.option.ui.chatWidth.1000')
                  : t('settings.option.ui.chatWidth.wide')
              }
              data-tooltip={
                chatWidthMode === 'wide'
                  ? t('settings.option.ui.chatWidth.1000')
                  : t('settings.option.ui.chatWidth.wide')
              }
            >
              <span className={styles.toolBtnIcon}>
                <WidthModeIcon mode={chatWidthMode} />
              </span>
            </button>
          )}
        {contextUsageRing}
        {!isMobile && showCommandAction && (
          <button
            type="button"
            className={`${styles.toolBtn} ${styles.toolBtnCompact}`}
            data-web-shell-command-button
            aria-label={t('help.shortcut.commandMenu')}
            title={t('help.shortcut.commandMenu')}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              if (!core.openSlashMenu()) {
                core.insertText('/');
                core.focus();
              }
            }}
          >
            <span className={styles.toolBtnIcon}>
              <SlashIcon />
            </span>
          </button>
        )}
      </>
    );

    const modeToggle = isMobile && simpleVariantEnabled && (
      <button
        type="button"
        className={styles.toolBtn}
        data-hide-during-mobile-voice
        data-web-shell-composer-expand={isSimple ? '' : undefined}
        data-web-shell-composer-collapse={!isSimple ? '' : undefined}
        aria-label={t(
          isSimple
            ? 'composerMobile.advancedMode'
            : 'composerMobile.simpleMode',
        )}
        title={t(
          isSimple
            ? 'composerMobile.advancedMode'
            : 'composerMobile.simpleMode',
        )}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          if (!isSimple) core.setShellMode(false);
          setAdvancedMode((current) => !current);
          core.focus();
        }}
      >
        {isSimple ? <Settings2Icon /> : <PanelBottomCloseIcon />}
      </button>
    );

    // The touch chip fills the textarea without submitting and hides on typing.
    const mobileFollowupSuggestion =
      !disabled &&
      core.mobileComposer &&
      core.mobileComposer.value === '' &&
      core.followupState?.isVisible &&
      core.followupState.suggestion
        ? core.followupState.suggestion
        : null;
    const rightKeyLabel =
      mobileFollowupSuggestion &&
      !core.atMenu &&
      !core.slashMenu &&
      !searchMode &&
      !dialogOpen &&
      pendingDropFiles === null
        ? t('composerMobile.acceptFollowup')
        : t('composerMobile.caretRight');

    const controlsRow = showMobileControlsRow && (
      <div
        ref={mobileControlsRowRef}
        className={styles.mobileControlsRow}
        data-web-shell-mobile-controls-row
      >
        {sessionControls}
      </div>
    );
    const dictation = useCollapsedDictation(
      core,
      voiceBridge,
      collapsedVoice,
      currentMode === 'default' && !planMode && !workflowMode?.requested,
    );
    const primaryInput = (
      <>
        <div
          className={styles.editorArea}
          data-web-shell-hold-to-talk={canHold || undefined}
        >
          {core.shellMode && (
            <ShellModeChip
              cwd={atWorkspaceCwd}
              disabled={disabled}
              mobile={isMobile}
              showExitHint={!isMobile && !isSimple}
              onExit={() => core.toggleShellMode()}
              onFocusChange={(focused) =>
                (shellChipHadFocusRef.current = focused)
              }
            />
          )}
          {core.mobileComposer ? (
            // Touch devices get a plain textarea instead of CodeMirror:
            // mobile virtual keyboards and IMEs interact poorly with the
            // contenteditable editor (#5958). Enter inserts a newline
            // natively; submission goes through the Send button.
            <textarea
              ref={core.mobileComposer.textareaRef}
              className={styles.mobileTextarea}
              value={core.mobileComposer.value}
              onChange={core.mobileComposer.onChange}
              onCompositionStart={() => core.setComposing(true)}
              onCompositionEnd={() => core.setComposing(false)}
              onSelect={(event) => {
                core.resetVerticalColumn();
                core.mobileComposer?.onSelect?.(event);
              }}
              onKeyDown={core.mobileComposer.onKeyDown}
              onFocus={() => {
                clearSlashPanelPointerState();
                setMobileFocused(true);
                core.mobileComposer?.onFocus?.();
              }}
              onBlur={(event) => {
                setMobileFocused(false);
                const nextTarget = event.relatedTarget;
                const keepSlashMenu =
                  slashPanelPointerActiveRef.current ||
                  (nextTarget instanceof Node &&
                    (slashPanelRef.current?.contains(nextTarget) ||
                      slashDetailRef.current?.contains(nextTarget)));
                core.mobileComposer?.onBlur(event, { keepSlashMenu });
              }}
              placeholder={
                canHold &&
                core.mobileComposer.placeholder === t('editor.placeholder')
                  ? t('composerMobile.tapOrHold')
                  : core.mobileComposer.placeholder
              }
              // `disabled` makes the browser drop focus on the populated value
              // while a first prompt prepares, closing the keyboard before the
              // composer can clear and blur it. `readOnly` keeps focus; the
              // hook's submit guards still refuse the send.
              readOnly={core.disabled}
              aria-disabled={core.disabled || undefined}
              rows={1}
              enterKeyHint="enter"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-web-shell-composer-editor
            />
          ) : (
            <div ref={core.containerRef} data-web-shell-composer-editor />
          )}
        </div>
        {!welcomeComposer && controlsRow}
        <div
          ref={toolbarRef}
          className={styles.toolbar}
          data-mobile-voice-active={mobileVoiceActive || undefined}
        >
          {!isSimple && toolbarLeading}
          {welcomeComposer && controlsRow}
          <div
            ref={toolbarRightRef}
            className={styles.toolbarRight}
            data-web-shell-simple-idle={simpleIdle ? '' : undefined}
          >
            {isMobile &&
              !isSimple &&
              !mobileVoiceActive &&
              !showAddMenuAction &&
              shellModeEnabled && (
                <button
                  type="button"
                  className={styles.toolBtn}
                  disabled={disabled}
                  aria-label={t(
                    core.shellMode
                      ? 'composerAdd.shell.exitLabel'
                      : 'composerAdd.shell.label',
                  )}
                  title={t(
                    core.shellMode
                      ? 'composerAdd.shell.exitLabel'
                      : 'composerAdd.shell.label',
                  )}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation();
                    core.toggleShellMode();
                  }}
                >
                  <span aria-hidden="true">!</span>
                </button>
              )}
            {!isSimple && toolbarSecondary}
            {showSimpleContextUsageRing && contextUsageRing}
            {modeToggle}
            {showVoiceToolbarAction &&
              (LiveVoiceButtonComponent || VoiceButtonComponent) && (
                <ComposerVoiceControls
                  LiveVoiceButtonComponent={LiveVoiceButtonComponent}
                  VoiceButtonComponent={VoiceButtonComponent}
                  liveVoiceRef={voiceBridge.liveVoiceRef}
                  voiceButtonRef={voiceButtonRef}
                  liveVoicePortalContainer={liveVoicePortalContainer}
                  liveVoicePortalVariant={collapsedVoice?.livePortalVariant}
                  hideInactiveLiveTrigger={
                    showPrimaryButton ||
                    isSimple ||
                    (isMobile &&
                      Boolean(showAddMenuAction) &&
                      (mobileVoiceActive ||
                        (!showMobileControlsRow && !mobileLiveTriggerFits)))
                  }
                  liveVoiceOpen={voiceBridge.liveVoiceOpen}
                  onLiveVoiceOpenChange={voiceBridge.setLiveVoiceOpen}
                  onLiveVoiceSupportedChange={voiceBridge.setLiveVoiceSupported}
                  onLiveVoiceActiveChange={voiceBridge.setLiveVoiceActive}
                  onLiveRequestFocusFallback={() => {
                    containerRef.current
                      ?.querySelector<HTMLButtonElement>(
                        '[data-testid="composer-add-menu-trigger"]',
                      )
                      ?.focus();
                  }}
                  isSimple={isSimple}
                  hideSimpleVoice={isSimple && !simpleIdle && !voiceActive}
                  disabled={disabled}
                  onVoiceActiveChange={setVoiceActive}
                  onVoiceAvailableChange={voiceBridge.setVoiceAvailable}
                  voiceTarget={voiceTarget}
                  voiceStatusRevision={voiceStatusRevision}
                  voicePortalContainer={voiceBridge.voicePortalContainer}
                  composerScopeKey={composerScopeKey}
                  sessionKey={sessionId}
                  {...dictation}
                  submitBlocked={core.submitBlocked}
                  submitLoading={submitLoading}
                />
              )}
            {showMobileStopButton && (
              <button
                type="button"
                className={`${styles.sendBtn} ${styles.sendBtnRunning}`}
                disabled={cancelPreparing || !onCancel}
                data-web-shell-composer-stop
                {...touchDownGuard}
                aria-label={t('composerMobile.stop')}
                onClick={(event) => {
                  event.stopPropagation();
                  onCancel?.();
                }}
              >
                <StopIcon />
              </button>
            )}
            <button
              type="button"
              hidden={!showPrimaryButton}
              data-web-shell-composer-continue={continueAction ? '' : undefined}
              aria-disabled={continueAction?.pending || undefined}
              className={
                submitLoading || stopAffordance
                  ? `${styles.sendBtn} ${styles.sendBtnRunning}${
                      cancelArmed ? ` ${styles.sendBtnArmed}` : ''
                    }`
                  : styles.sendBtn
              }
              disabled={
                continueAction
                  ? disabled
                  : submitLoading ||
                    (stopAffordance
                      ? !onCancel
                      : core.submitBlocked ||
                        (!core.hasContent && !voiceActive))
              }
              data-web-shell-composer-submit={continueAction ? undefined : true}
              {...touchDownGuard}
              onKeyDown={(e) => {
                // Key auto-repeat must not activate the Stop button that replaces Play.
                if (e.repeat && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                const tap = pressWasTouchRef.current && e.detail > 0;
                if (continueAction) {
                  if (continueAction.pending) return;
                  ignoreStopTapUntil.current = tap
                    ? e.timeStamp + TOUCH_DOUBLE_TAP_WINDOW_MS
                    : 0;
                  continueAction.onClick();
                  return;
                }
                if (submitLoading) {
                  return;
                }
                if (stopAffordance) {
                  // WebKit reports detail 1 for both taps. Only consume the
                  // trailing tap so the next deliberate Stop still works.
                  const repeatedTap =
                    tap && e.timeStamp < ignoreStopTapUntil.current;
                  ignoreStopTapUntil.current = 0;
                  if (!repeatedTap && e.detail <= 1) onCancel?.();
                  return;
                }
                core.submitText();
              }}
              aria-label={
                continueAction?.label ??
                (submitLoading
                  ? t('common.loading')
                  : stopAffordance
                    ? cancelArmed && !isMobile
                      ? t('stream.cancelArmed')
                      : t(isMobile ? 'composerMobile.stop' : 'stream.cancel')
                    : t('editor.send'))
              }
              title={
                isRunning && cancelArmed && !isMobile
                  ? t('stream.cancelArmed')
                  : continueAction?.label
              }
            >
              {submitLoading || continueAction?.pending ? (
                <LoadingIcon />
              ) : continueAction ? (
                <PlayIcon size={16} fill="currentColor" aria-hidden="true" />
              ) : stopAffordance ? (
                cancelArmed && !isMobile ? (
                  <span className={styles.escLabel} aria-hidden="true">
                    Esc
                  </span>
                ) : (
                  <StopIcon />
                )
              ) : (
                <SendIcon />
              )}
            </button>
            <span role="status" aria-live="polite" className={styles.srOnly}>
              {isRunning && cancelArmed && !isMobile
                ? t('stream.cancelArmed')
                : ''}
            </span>
          </div>
        </div>
      </>
    );

    return (
      <div
        className={`${styles.editorShell} ${welcomeComposer ? styles.welcome : ''} ${
          modeDropdownOpen || modelDropdownOpen
            ? styles.editorShellDropdownOpen
            : ''
        }`}
        data-composer
        data-web-shell-composer
        data-web-shell-composer-variant={isSimple ? 'simple' : 'default'}
        data-web-shell-simple-voice-active={
          isSimple && voiceActive ? '' : undefined
        }
        data-web-shell-mobile-composer={isMobile || undefined}
        data-web-shell-shell-mode={core.shellMode ? '' : undefined}
        data-web-shell-compact-composer={compactOverlays ? '' : undefined}
        onDragOver={cancelShellFileDrag}
        onDrop={cancelShellFileDrag}
      >
        {previewImage && (
          <DraftImagePreview
            id={draftImagePreviewId}
            image={previewImage}
            onClose={() => {
              setPreviewImage(null);
              focusComposer();
            }}
          />
        )}
        {renderFirstTasks &&
          welcomeComposer &&
          !disabled &&
          !isRunning &&
          !composerPreparing &&
          !core.submitBlocked &&
          !core.shellMode &&
          !core.hasContent &&
          !core.hasAttachments &&
          !core.composerTags.length &&
          !core.getText() &&
          !voiceActive &&
          !fileUpload.uploads.length &&
          renderFirstTasks(core.handle)}
        {fileUpload.uploads.length > 0 && (
          <div className={styles.uploadStrip} data-web-shell-upload-strip>
            {/* One live region per strip, fed only by terminal transitions:
                per-row regions would announce every >=2% progress tick. */}
            <div className={styles.srOnly} role="status" aria-live="polite">
              {fileUpload.uploads
                .filter(
                  (upload) =>
                    upload.status === 'done' || upload.status === 'error',
                )
                .map(
                  (upload) =>
                    `${upload.file.name}: ${uploadStatusText(upload)}`,
                )
                .join(' \u2014 ')}
            </div>
            {fileUpload.uploads.map((upload) => {
              const busy =
                upload.status === 'pending' || upload.status === 'uploading';
              const previewable =
                Boolean(onAttachmentPreview) &&
                upload.status === 'done' &&
                Boolean(upload.resultPath);
              return (
                <div
                  key={upload.id}
                  className={styles.uploadRow}
                  data-status={upload.status}
                  data-previewable={previewable || undefined}
                >
                  <button
                    type="button"
                    className={styles.uploadRowPreview}
                    disabled={!previewable}
                    onClick={() =>
                      onAttachmentPreview?.({
                        name: upload.file.name,
                        workspacePath: upload.resultPath!,
                      })
                    }
                  >
                    <FileTypeIcon
                      name={upload.file.name}
                      mimeType={upload.file.type}
                      size={20}
                      className={styles.uploadRowIcon}
                      aria-hidden="true"
                    />
                    <span
                      className={styles.uploadRowName}
                      title={upload.file.name}
                    >
                      {upload.file.name}
                    </span>
                    <span className={styles.uploadRowStatus}>
                      {busy && (
                        <LoaderCircleIcon
                          className={styles.uploadRowSpinner}
                          aria-hidden="true"
                        />
                      )}
                      <span
                        className={styles.uploadRowStatusText}
                        title={uploadStatusText(upload)}
                      >
                        {uploadStatusText(upload)}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className={styles.uploadRowAction}
                    aria-label={
                      busy
                        ? t('composer.upload.cancel')
                        : t('composer.upload.dismiss')
                    }
                    onClick={(event) => {
                      event.stopPropagation();
                      fileUpload.removeUpload(upload.id);
                    }}
                  >
                    <XIcon aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div
          ref={containerRef}
          className={styles.container}
          style={
            mobileContextRowHeight === undefined
              ? undefined
              : ({
                  '--chat-editor-context-row-height': `${mobileContextRowHeight}px`,
                } as CSSProperties)
          }
          data-web-shell-composer-surface
          tabIndex={-1}
          data-at-panel-open={hasAtMenu || undefined}
          data-upload-drag-active={uploadDragActive || undefined}
          data-session-drag-active={sessionDragActive || undefined}
          data-image-drag-active={
            (core.imageDragActive && !uploadDragActive) || undefined
          }
          aria-busy={core.pendingImageBatchCount > 0 || undefined}
          {...core.imageTransferHandlers}
          onDragEnter={handleUploadDragEnter}
          onDragOver={handleUploadDragOver}
          onDragOverCapture={(event) => {
            if (!handleSessionDrag(event)) {
              core.imageTransferHandlers.onDragOverCapture(event);
            }
          }}
          onDragLeave={handleDragLeave}
          onDropCapture={(event) => {
            if (!handleSessionDrag(event)) handleUploadDrop(event);
          }}
          // Preserve the legacy marker for composers with the glow enabled.
          data-dac-glow={composerGlowEnabled || undefined}
          onClick={(event) => {
            setModeDropdownOpen(false);
            setModelDropdownOpen(false);
            if (
              event.target instanceof Element &&
              event.target.closest('[data-web-shell-mobile-editing-actions]')
            )
              return;
            core.focus();
          }}
        >
          {composerGlowEnabled && (
            <>
              <div className={styles.dacAura} aria-hidden="true" />
              <div className={styles.dacHalo} aria-hidden="true" />
            </>
          )}
          {uploadEnabled && (
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className={styles.hiddenUploadInput}
              data-web-shell-upload-input
              onChange={handleUploadPickerChange}
              tabIndex={-1}
              aria-hidden="true"
            />
          )}
          {searchMode && (
            <HistorySearchPanel
              isMobile={isMobile}
              disabled={disabled}
              sendDisabled={
                core.submitBlocked || core.pastedFiles.some(isPastedTable)
              }
              searchQuery={searchQuery}
              searchMatches={searchMatches}
              searchItems={searchItems}
              canManageHistory={canManageHistory}
              searchActiveIndex={searchActiveIndex}
              searchInputRef={searchInputRef}
              searchUiRef={searchUiRef}
              onSearchInput={handleSearchInput}
              onSearchCompositionEnd={handleSearchCompositionEnd}
              onSearchKeyDown={handleSearchKeyDown}
              onClose={closeSearch}
              onSelect={(match) => {
                if (restoreSearchMatch) {
                  restoreSearchMatch(match);
                } else {
                  core.replaceEditorText(match);
                }
                closeSearch(false);
              }}
              onSend={(match) => submitSearchMatch(match)}
              onTogglePin={toggleHistoryPin}
              onDelete={deleteHistoryEntry}
            />
          )}
          <div
            className={styles.content}
            data-web-shell-composer-content
            data-mobile-editing-active={
              mobileFocused || mobileFocus.keysFocused ? 'true' : undefined
            }
          >
            {core.pastedImages.length > 0 && (
              <div className={styles.images} data-web-shell-composer-images>
                {core.pastedImages.map((img, i) => {
                  return (
                    <div key={i} className={styles.imageThumb}>
                      <DraftImageThumbnail
                        image={img}
                        previewId={draftImagePreviewId}
                        expanded={previewImage === img}
                        onPreview={
                          draftImagePreviewInComposer || previewImage
                            ? setPreviewImage
                            : undefined
                        }
                        onDockPreview={onImagePreview}
                      />
                      <PastedImageUploadStatus image={img} />
                      <button
                        type="button"
                        className={styles.imageRemove}
                        disabled={disabled}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (disabled) return;
                          core.removeImage(i);
                        }}
                        aria-label={t('composer.removeImage')}
                      >
                        <svg
                          width="8"
                          height="8"
                          viewBox="0 0 10 10"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path
                            d="M2 2l6 6M8 2l-6 6"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {(replyQuotes.length > 0 ||
              core.composerTags.length > 0 ||
              core.pastedFiles.length > 0) && (
              <div
                className={styles.attachments}
                data-web-shell-composer-attachments
              >
                <ComposerReplyQuotes
                  quotes={replyQuotes}
                  isMobile={isMobile}
                  disabled={disabled}
                  onLocate={onLocateReplyQuote}
                  onRemove={(i) => {
                    core.removeReplyQuote?.(i);
                    core.focus();
                  }}
                />
                {core.composerTags.length > 0 && (
                  <TooltipPrimitive.Provider
                    delayDuration={0}
                    disableHoverableContent={false}
                  >
                    <div className={styles.tags}>
                      {core.composerTags.map((tag) => {
                        const tagInfo = {
                          tag,
                          placement: 'composer' as const,
                          readonly: false,
                        };
                        let tooltip: ReactNode | null | undefined;
                        try {
                          tooltip = renderComposerTagTooltip?.(tagInfo);
                        } catch (error) {
                          console.warn(
                            '[WebShell] composer tag tooltip render failed',
                            error,
                          );
                        }
                        return (
                          <TopComposerTag
                            key={tag.id}
                            tag={tag}
                            content={renderComposerTagContent(tag)}
                            tooltip={tooltip}
                            onActivate={
                              onComposerTagClick ||
                              (isPreviewableFileComposerTag(tag) &&
                                onAttachmentPreview)
                                ? (anchorRect) =>
                                    handleComposerTagClick({
                                      ...tagInfo,
                                      anchorRect,
                                    })
                                : undefined
                            }
                            onRemove={
                              tag.removable !== false
                                ? () => {
                                    core.removeTopTag(tag.id);
                                    core.viewRef.current?.focus();
                                  }
                                : undefined
                            }
                          />
                        );
                      })}
                    </div>
                  </TooltipPrimitive.Provider>
                )}
                {core.pastedFiles.length > 0 && (
                  <div className={styles.files}>
                    {core.pastedFiles.map((file, i) => {
                      const foldedText = file.text;
                      // A folded paste is named after its own title, so the
                      // card renders that title; the name is the fallback for a
                      // paste with nothing to derive one from.
                      const title =
                        foldedText === undefined || isPastedTable(file)
                          ? file.name
                          : pastedTextTitle(foldedText, file.name);
                      const openPreview = () =>
                        onAttachmentPreview?.({
                          name: file.name,
                          mimeType: file.media_type,
                          ...(file.data ? { data: file.data } : {}),
                          ...(foldedText !== undefined
                            ? { text: foldedText }
                            : {}),
                        });
                      const removeButton = (
                        <button
                          type="button"
                          className={styles.fileChipRemove}
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (disabled) return;
                            core.removeFile(i);
                          }}
                          aria-label={t('composer.removeTag', { name: title })}
                        >
                          <svg
                            width="8"
                            height="8"
                            viewBox="0 0 10 10"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path
                              d="M2 2l6 6M8 2l-6 6"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      );
                      if (foldedText === undefined) {
                        return (
                          <div
                            key={`${file.name}-${i}`}
                            className={`${styles.fileChip}${
                              onAttachmentPreview
                                ? ` ${styles.fileChipPreviewable}`
                                : ''
                            }`}
                          >
                            <button
                              type="button"
                              className={styles.fileChipPreview}
                              disabled={!onAttachmentPreview}
                              onClick={openPreview}
                            >
                              <FileAttachmentContent
                                name={file.name}
                                mimeType={file.media_type}
                              />
                            </button>
                            {removeButton}
                          </div>
                        );
                      }
                      // The size is omitted rather than derived from the text
                      // length, which would label characters as bytes.
                      const meta =
                        file.size === undefined
                          ? undefined
                          : formatAttachmentSize(file.size);
                      return (
                        <div
                          key={`${file.name}-${i}`}
                          className={`${styles.fileChip} ${styles.fileChipText}`}
                        >
                          <span className={styles.fileChipIcon}>
                            <FileTypeIcon
                              name={file.name}
                              mimeType={file.media_type}
                              size={24}
                              aria-hidden="true"
                            />
                          </span>
                          <span className={styles.fileChipBody}>
                            <button
                              type="button"
                              className={styles.fileChipTitle}
                              title={title}
                              disabled={!onAttachmentPreview}
                              onClick={openPreview}
                            >
                              {title}
                            </button>
                            <span className={styles.fileChipMeta}>
                              <button
                                type="button"
                                className={styles.fileChipExpand}
                                disabled={disabled}
                                onClick={() => {
                                  if (disabled) return;
                                  core.expandPastedText(i);
                                }}
                              >
                                {t('editor.pastedTextShowInEditor')}
                                <ChevronRightIcon
                                  size={12}
                                  className="rtl:-scale-x-100"
                                  aria-hidden="true"
                                />
                              </button>
                              {meta === undefined ? null : <span>{meta}</span>}
                            </span>
                          </span>
                          {removeButton}
                        </div>
                      );
                    })}
                  </div>
                )}
                {core.pastedFiles.some((file) =>
                  /\.xls[xmb]?$/i.test(file.name),
                ) && (
                  <DataFileHint
                    attach
                    uploadLimit={uploadEnabled ? maxUploadBytes : undefined}
                  />
                )}
              </div>
            )}
            {uploadDragActive && (
              <div
                className={styles.uploadDropOverlay}
                data-web-shell-upload-drop-overlay
              >
                <UploadIcon aria-hidden="true" />
                <span>{t('composer.upload.drop')}</span>
              </div>
            )}
            {core.slashMenu && (
              <SlashCommandPanel
                menu={core.slashMenu}
                commands={commands}
                skills={skills}
                loading={skillsLoading}
                loadError={skillsLoadError}
                anchorRef={containerRef}
                panelRef={slashPanelRef}
                detailRef={slashDetailRef}
                compact={compactOverlays}
                mobile={isMobile}
                onPanelInteractStart={markSlashPanelPointerStart}
                onPanelInteractEnd={markSlashPanelPointerEnd}
                onClose={core.closeSlashMenu}
                onSelect={core.selectSlashCompletion}
                onAccept={(index) => {
                  clearSlashPanelPointerState();
                  return core.acceptSlashCompletion(index, true);
                }}
              />
            )}
            {core.atMenu && (
              <AtMentionPanel
                menu={core.atMenu}
                anchorRef={containerRef}
                panelRef={atPanelRef}
                compact={compactOverlays}
                mobile={Boolean(core.mobileComposer)}
                onSelect={core.selectAtCompletion}
                onAccept={core.acceptAtCompletion}
                onBack={() => {
                  const result = core.backAtCategories();
                  if (result === 'categories') {
                    window.setTimeout(() => core.focus(), 0);
                  }
                  return Boolean(result);
                }}
                onSearch={core.updateAtSearch}
                onSelectTab={core.selectAtTab}
              />
            )}
            {core.mobileComposer && !isSimple && !mobileVoiceActive && (
              <div
                className={styles.mobileEditingActions}
                data-web-shell-mobile-editing-actions
                data-idle={
                  !welcomeComposer &&
                  !mobileFocused &&
                  !mobileContextRowVisible &&
                  !isRunning &&
                  !mobileFollowupSuggestion &&
                  core.mobileComposer.value === ''
                }
                data-has-collapse-composer={
                  !mobileFocused && onCollapseComposer ? 'true' : undefined
                }
                data-has-context-row={
                  mobileContextRowVisible ? 'true' : undefined
                }
                data-mobile-layout={mobileLayoutTier}
                {...mobileFocus.actionsProps}
              >
                {mobileContextRowVisible && (
                  <div
                    ref={mobileContextRowRef}
                    className={styles.mobileContextRow}
                  >
                    {workspaceControls(false, {
                      compactGit: mobileLayoutTier === 'medium',
                      includeWorkspace:
                        contextChipPlacement !== 'header' &&
                        contextChipPlacement !== 'external',
                    })}
                  </div>
                )}
                <div
                  className={styles.mobileEditingKeys}
                  data-web-shell-mobile-editing-keys
                  {...mobileFocus.keysProps}
                >
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.caretUp')}
                    title={t('composerMobile.caretUp')}
                    data-web-shell-mobile-caret-up
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('up')}
                  >
                    <ArrowUpIcon />
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.caretDown')}
                    title={t('composerMobile.caretDown')}
                    data-web-shell-mobile-caret-down
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('down')}
                  >
                    <ArrowDownIcon />
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={rightKeyLabel}
                    title={rightKeyLabel}
                    data-web-shell-mobile-caret-right
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('right')}
                  >
                    <ArrowRightIcon />
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.insertSlash')}
                    title={t('composerMobile.insertSlash')}
                    data-web-shell-mobile-insert-slash
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('slash')}
                  >
                    <SlashIcon />
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.insertAt')}
                    aria-haspopup="listbox"
                    aria-expanded={hasAtMenu}
                    title={t('composerMobile.insertAt')}
                    data-web-shell-mobile-insert-at
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('at')}
                  >
                    <AtSignIcon aria-hidden="true" />
                  </button>
                  {/* Beside the Up/Down recall keys: the Add drawer buries
                      this below every attachment and reference page, which
                      is too deep for the only entry to past prompts. */}
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.history')}
                    title={t('composerMobile.history')}
                    data-web-shell-mobile-history
                    aria-expanded={searchMode}
                    onTouchStart={(event) => event.stopPropagation()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() =>
                      searchMode
                        ? closeSearch(true)
                        : core.searchState.openHistorySearch()
                    }
                  >
                    <HistoryIcon />
                  </button>
                  <div className={styles.mobileEditingTail}>
                    {!mobileFocused && onCollapseComposer ? (
                      <button
                        key="mobile-collapse-composer"
                        type="button"
                        className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                        aria-label={t('composerMobile.collapseComposer')}
                        title={t('composerMobile.collapseComposer')}
                        data-web-shell-mobile-collapse-composer
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          clearSlashPanelPointerState();
                          core.closeSlashMenu();
                          core.closeAtMenu();
                          if (searchMode) closeSearch(true, false);
                          setModeDropdownOpen(false);
                          setModelDropdownOpen(false);
                          setActiveContextMenu(null);
                          setExpandedEditor(false);
                          onCollapseComposer();
                        }}
                      >
                        <PanelBottomCloseIcon />
                      </button>
                    ) : (
                      <button
                        key="mobile-hide-keyboard"
                        type="button"
                        className={`${styles.toolBtn} ${styles.mobileEditingActionBtn} ${
                          mobileFocused ? '' : styles.mobileKeyboardPlaceholder
                        }`}
                        disabled={!mobileFocused}
                        aria-hidden={!mobileFocused}
                        aria-label={t('composerMobile.hideKeyboard')}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          clearSlashPanelPointerState();
                          core.closeSlashMenu();
                          core.closeAtMenu();
                          core.mobileComposer?.textareaRef.current?.blur();
                        }}
                      >
                        <KeyboardIcon />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                      disabled={disabled}
                      aria-label={t('composerMobile.expand')}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        const textarea =
                          core.mobileComposer?.textareaRef.current;
                        expandedSelectionRef.current = [
                          textarea?.selectionStart ?? 0,
                          textarea?.selectionEnd ?? 0,
                        ];
                        core.closeSlashMenu();
                        core.closeAtMenu();
                        setExpandedEditor(true);
                      }}
                    >
                      <Maximize2Icon />
                    </button>
                  </div>
                </div>
              </div>
            )}
            {mobileFollowupSuggestion && (
              <div
                className={styles.mobileFollowup}
                data-web-shell-mobile-followup
              >
                <button
                  type="button"
                  className={styles.mobileFollowupAccept}
                  data-web-shell-mobile-followup-accept
                  aria-label={`${t('composerMobile.acceptFollowup')}: ${mobileFollowupSuggestion}`}
                  title={t('composerMobile.acceptFollowup')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => core.onAcceptFollowup('tab')}
                >
                  <TextCursorInputIcon
                    size={14}
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <span className={styles.mobileFollowupText}>
                    {mobileFollowupSuggestion}
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.toolBtn}
                  data-web-shell-mobile-followup-dismiss
                  disabled={!core.onDismissFollowup}
                  aria-label={t('composerMobile.dismissFollowup')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    // Dismissing must not bubble into the composer surface's
                    // focus handler: that would focus the empty textarea and
                    // pop the keyboard for a user who only ignored a hint.
                    event.stopPropagation();
                    core.onDismissFollowup?.();
                  }}
                >
                  <XIcon />
                </button>
              </div>
            )}
            {!disabled &&
              core.shellMode &&
              !core.hasContent &&
              (core.shellHistoryQuickItems?.length ?? 0) > 0 && (
                <ShellHistoryQuickStrip
                  commands={core.shellHistoryQuickItems ?? []}
                  onSelect={(command) =>
                    core.fillShellHistoryCommand?.(command)
                  }
                  t={t}
                />
              )}
            <div
              className={styles.inputRow}
              data-web-shell-simple-editing={simpleEditing || undefined}
              {...press}
            >
              {isSimple && renderAddMenu()}
              {primaryInput}
            </div>
            <div
              ref={toolbarMeasurementsRef}
              className={styles.toolbarMeasurements}
              aria-hidden="true"
            >
              {workspaceChipInToolbar && selectedWorkspace && (
                <>
                  <span
                    data-toolbar-measure="workspaceSelect:collapsed"
                    className={`${styles.toolBtn} ${styles.workspaceSelectTrigger} ${styles.workspaceSelectTriggerCompact}`}
                  >
                    <FolderClosedIcon size={16} strokeWidth={1.2} />
                    <span className={styles.toolBtnText}>
                      {selectedWorkspaceLabel}
                    </span>
                    <span className={styles.toolBtnArrow}>
                      <ChevronDownIcon />
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="workspaceSelect:expanded"
                    className={`${styles.toolBtn} ${styles.workspaceSelectTrigger}`}
                  >
                    <FolderClosedIcon size={16} strokeWidth={1.2} />
                    <span className={styles.toolBtnText}>
                      {selectedWorkspaceLabel}
                    </span>
                    <span className={styles.toolBtnArrow}>
                      <ChevronDownIcon />
                    </span>
                  </span>
                </>
              )}
              {workspaceIndicatorVisible && workspaceName && (
                <>
                  <span
                    data-toolbar-measure="workspace:collapsed"
                    className={`${styles.workspaceChip} ${styles.workspaceChipCompact}`}
                  >
                    <span className={styles.workspaceChipIcon} />
                    <span className={styles.workspaceChipText}>
                      {workspaceName}
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="workspace:expanded"
                    className={styles.workspaceChip}
                  >
                    <span className={styles.workspaceChipIcon} />
                    <span className={styles.workspaceChipText}>
                      {workspaceName}
                    </span>
                  </span>
                </>
              )}
              {gitChipInToolbar && gitBranch && (
                <>
                  {renderGitBranchMeasure(true, false, 'gitBranch:collapsed')}
                  {renderGitBranchMeasure(false, false, 'gitBranch:label')}
                  {renderGitBranchMeasure(false, true, 'gitBranch:expanded')}
                </>
              )}
              {showModeAction && (
                <ApprovalModeMeasurements
                  mode={currentMode}
                  label={modeLabel}
                />
              )}
              {showPlanChip && (
                <>
                  <span
                    data-toolbar-measure="plan:collapsed"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode="plan" />
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="plan:expanded"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode="plan" />
                    </span>
                    <span className={styles.toolBtnText}>{planLabel}</span>
                  </span>
                </>
              )}
              {showPlanSwitch && (
                <>
                  <span
                    data-toolbar-measure="plan:collapsed"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode="plan" />
                    </span>
                    <Switch size="sm" tabIndex={-1} checked={planMode} />
                  </span>
                  <span
                    data-toolbar-measure="plan:expanded"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnText}>{planLabel}</span>
                    <Switch size="sm" tabIndex={-1} checked={planMode} />
                  </span>
                </>
              )}
              {showWorkflowChip && (
                <>
                  <span
                    data-toolbar-measure="workflow:collapsed"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <GitBranchIcon />
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="workflow:expanded"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <GitBranchIcon />
                    </span>
                    <span className={styles.toolBtnText}>
                      {t('workflow.title')}
                    </span>
                  </span>
                </>
              )}
              {showWorkflowSwitch && (
                <>
                  <span
                    data-toolbar-measure="workflow:collapsed"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <GitBranchIcon />
                    </span>
                    <Switch
                      size="sm"
                      tabIndex={-1}
                      checked={Boolean(workflowControl?.mode?.requested)}
                    />
                  </span>
                  <span
                    data-toolbar-measure="workflow:expanded"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnText}>
                      {t('workflow.title')}
                    </span>
                    <Switch
                      size="sm"
                      tabIndex={-1}
                      checked={Boolean(workflowControl?.mode?.requested)}
                    />
                  </span>
                </>
              )}
              <span
                data-toolbar-measure="model:collapsed"
                className={`${styles.toolBtn} ${styles.modelToolBtn} ${styles.toolBtnCompact}`}
              >
                <span className={styles.toolBtnModelIcon}>
                  <ModelIcon />
                </span>
                <span className={styles.toolBtnText}>
                  {normalizedModelChipLabel}
                </span>
                <span className={styles.toolBtnArrow}>
                  <ChevronDownIcon />
                </span>
              </span>
              <span
                data-toolbar-measure="model:expanded"
                className={`${styles.toolBtn} ${styles.modelToolBtn}`}
              >
                <span className={styles.toolBtnModelIcon}>
                  <ModelIcon />
                </span>
                <span className={styles.toolBtnText}>
                  {normalizedModelChipLabel}
                </span>
                <span className={styles.toolBtnArrow}>
                  <ChevronDownIcon />
                </span>
              </span>
            </div>
          </div>
        </div>
        {/* Mobile voice mode strips the toolbar down to the microphone and
            send, so the row follows it out of the way. Wide/medium touch
            layouts keep workspace/Git inline with the editing keys; narrow
            phones move the context strip below the composer while blurred so
            the 6-key editing bar stays strictly single-row. */}
        {((!isSimple && !isMobile && contextRowVisible && !mobileVoiceActive) ||
          mobileBelowContextRowVisible) && (
          <div
            className={styles.contextRow}
            data-web-shell-composer-context-row
          >
            {isMobile ? (
              workspaceControls(false, {
                includeWorkspace:
                  contextChipPlacement !== 'header' &&
                  contextChipPlacement !== 'external',
              })
            ) : (
              <>
                {workspaceSelectVisible && renderWorkspaceSelector(false)}
                {gitBranchVisible && renderGitBranchChip(false)}
                {gitContextControl}
              </>
            )}
          </div>
        )}
        {core.mobileComposer && (
          <Dialog open={expandedEditor} onOpenChange={setExpandedEditor}>
            <DialogContent
              className={styles.mobileExpandedEditor}
              aria-describedby={undefined}
              showCloseButton={false}
              data-web-shell-expanded-editor
              data-web-shell-shell-mode={core.shellMode ? '' : undefined}
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                core.mobileComposer?.expandedTextareaRef.current?.focus();
                core.mobileComposer?.expandedTextareaRef.current?.setSelectionRange(
                  ...expandedSelectionRef.current,
                );
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (disabled) {
                  if (document.activeElement === document.body)
                    containerRef.current?.focus();
                } else {
                  const textarea = core.mobileComposer?.textareaRef.current;
                  textarea?.focus();
                  textarea?.setSelectionRange(...expandedSelectionRef.current);
                }
              }}
            >
              <div className={styles.mobileExpandedHeader}>
                <DialogTitle>{t('composerMobile.expand')}</DialogTitle>
                <Button
                  variant="ghost"
                  className="size-11"
                  aria-label={t('composerMobile.hideKeyboard')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    core.mobileComposer?.expandedTextareaRef.current?.blur()
                  }
                >
                  <KeyboardIcon />
                </Button>
                <Button
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setExpandedEditor(false)}
                >
                  {t('composerMobile.done')}
                </Button>
              </div>
              <textarea
                ref={core.mobileComposer.expandedTextareaRef}
                value={core.mobileComposer.value}
                onChange={core.mobileComposer.onChange}
                onCompositionStart={() => core.setComposing(true)}
                onCompositionEnd={() => core.setComposing(false)}
                onKeyDown={core.mobileComposer.onKeyDown}
                onPasteCapture={core.imageTransferHandlers.onPasteCapture}
                onFocus={() => core.mobileComposer?.onFocus?.()}
                onBlur={(event) => {
                  expandedSelectionRef.current = [
                    event.currentTarget.selectionStart,
                    event.currentTarget.selectionEnd,
                  ];
                  core.mobileComposer?.onBlur();
                }}
                readOnly={core.disabled}
                aria-disabled={core.disabled || undefined}
                onSelect={(event) => {
                  expandedSelectionRef.current = [
                    event.currentTarget.selectionStart,
                    event.currentTarget.selectionEnd,
                  ];
                  core.resetVerticalColumn();
                }}
                className={styles.mobileExpandedTextarea}
                aria-label={
                  mobileFollowupSuggestion ?? core.mobileComposer.placeholder
                }
                placeholder={
                  mobileFollowupSuggestion ?? core.mobileComposer.placeholder
                }
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="enter"
              />
              {core.pastedImages.length + core.pastedFiles.length > 0 && (
                <div
                  role="status"
                  className="text-sm text-muted-foreground"
                  data-web-shell-expanded-attachments
                >
                  {t('composerMobile.attachments', {
                    count: core.pastedImages.length + core.pastedFiles.length,
                  })}
                </div>
              )}
              {isRunning && (
                <Button
                  variant="outline"
                  className="min-h-11"
                  disabled={cancelPreparing || !onCancel}
                  onClick={onCancel}
                >
                  {t('composerMobile.stop')}
                </Button>
              )}
            </DialogContent>
          </Dialog>
        )}
        {tablePaste && (
          <TablePasteDialog
            paste={tablePaste}
            core={core}
            close={() => setTablePaste(undefined)}
          />
        )}
        <Dialog
          open={pendingDropFiles !== null}
          onOpenChange={(open) => {
            if (!open) setPendingDropFiles(null);
          }}
        >
          <DialogContent
            data-web-shell-drop-choice-dialog
            className="grid-cols-1 sm:max-w-lg"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              core.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {t('composer.dropChoice.title', {
                  count: pendingDropFiles?.length ?? 0,
                })}
              </DialogTitle>
              <DropFileDetails
                files={pendingDropFiles ?? []}
                uploadLimit={maxUploadBytes}
              />
            </DialogHeader>
            <DialogFooter className="sm:flex-wrap">
              <DialogClose asChild>
                <Button variant="outline" data-drop-action="cancel">
                  {t('composer.dropChoice.cancel')}
                </Button>
              </DialogClose>
              <Button
                variant="outline"
                data-drop-action="upload"
                onClick={uploadDroppedFiles}
              >
                {t('composer.dropChoice.upload')}
              </Button>
              <Button
                data-drop-action="reference"
                onClick={referenceDroppedFiles}
              >
                {t('composer.dropChoice.reference')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    );
  }),
);
