/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type {
  HistoryItem,
  HistoryItemBtw,
  ThoughtSummary,
  ShellConfirmationRequest,
  ConfirmationRequest,
  HistoryItemWithoutId,
  StreamingState,
  SettingInputRequest,
  PluginChoiceRequest,
} from '../types.js';
import type { TodoItem } from '../components/TodoDisplay.js';
import type { AuthUiState } from '../auth/useAuth.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import type { RecentSlashCommands } from '../hooks/useSlashCompletion.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type {
  IdeContext,
  ApprovalMode,
  IdeInfo,
  OutputStyleDefinition,
  SessionListItem,
} from '@qwen-code/qwen-code-core';
import type { DOMElement } from 'ink';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { PendingMcpServer } from '../hooks/useMcpApproval.js';
import type { PendingProjectHooks } from '../hooks/use-project-hooks-approval.js';
import type { ForwardedApproval } from '@qwen-code/qwen-code-core/agents/team/leaderPermissionBridge.js';
import type { ExtensionUpdateState } from '../state/extensions.js';
import type { UpdateObject } from '../utils/updateCheck.js';

import { type UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import { type HelpTab } from './UIActionsContext.js';
import { type RestartReason } from '../hooks/useIdeTrustListener.js';
import { type ProviderUpdateRequest } from '../hooks/useProviderUpdates.js';
import { type ArenaDialogType } from '../hooks/useArenaCommand.js';
import type { MicrophonePermission } from '../hooks/use-voice-input.js';
import type { StatusLinePresetConfig } from '../statusLinePresets.js';
import type { StartupIdeConnectionStatus } from '../../utils/events.js';

export interface PendingSkillView {
  name: string;
  description: string;
  /** Absolute path of the staged SKILL.md, for inline preview / open-in-editor. */
  stagedManifestPath: string;
}

export interface UIState {
  history: HistoryItem[];
  historyManager: UseHistoryManagerReturn;
  isThemeDialogOpen: boolean;
  themeError: string | null;
  auth: AuthUiState;
  isConfigInitialized: boolean;
  editorError: string | null;
  isEditorDialogOpen: boolean;
  debugMessage: string;
  quittingMessages: HistoryItem[] | null;
  isSettingsDialogOpen: boolean;
  isStatusLineDialogOpen: boolean;
  statusLineSettingsVersion?: number;
  statusLineConfigOverride?: StatusLinePresetConfig;
  statusLinePreviewConfig?: StatusLinePresetConfig;
  isMemoryDialogOpen: boolean;
  isSkillReviewDialogOpen: boolean;
  /** Pending auto-skills awaiting confirmation, plus their owning task id. */
  skillReviewPending: { taskId: string; skills: PendingSkillView[] } | null;
  isModelDialogOpen: boolean;
  isFastModelMode: boolean;
  isAdvisorModelMode: boolean;
  isVoiceModelMode: boolean;
  isVisionModelMode: boolean;
  isCompactionModelMode: boolean;
  isImageModelMode: boolean;
  isVideoModelMode?: boolean;
  modelDialogPersistScope: 'workspace' | 'user' | undefined;
  isTrustDialogOpen: boolean;
  activeArenaDialog: ArenaDialogType;
  isPermissionsDialogOpen: boolean;
  isApprovalModeDialogOpen: boolean;
  isEffortDialogOpen: boolean;
  isOutputStyleDialogOpen: boolean;
  outputStyleChoices: readonly OutputStyleDefinition[];
  isResumeDialogOpen: boolean;
  resumeMatchedSessions: SessionListItem[] | undefined;
  isDeleteDialogOpen: boolean;
  isHelpDialogOpen: boolean;
  activeHelpTab: HelpTab;
  slashCommands: readonly SlashCommand[];
  recentSlashCommands: RecentSlashCommands;
  pendingSlashCommandHistoryItems: HistoryItemWithoutId[];
  commandContext: CommandContext;
  shellConfirmationRequest: ShellConfirmationRequest | null;
  confirmationRequest: ConfirmationRequest | null;
  confirmUpdateExtensionRequests: ConfirmationRequest[];
  providerUpdateRequest: ProviderUpdateRequest | undefined;
  settingInputRequests: SettingInputRequest[];
  pluginChoiceRequests: PluginChoiceRequest[];
  memoryFileCount: number;
  streamingState: StreamingState;
  commandCancellationBlocked: boolean;
  initError: string | null;
  pendingLlmHistoryItems: HistoryItemWithoutId[];
  thought: ThoughtSummary | null;
  shellModeActive: boolean;
  userMessages: string[];
  buffer: TextBuffer;
  inputWidth: number;
  suggestionsWidth: number;
  isInputActive: boolean;
  shouldShowIdePrompt: boolean;
  shouldShowCommandMigrationNudge: boolean;
  commandMigrationTomlFiles: string[];
  isFolderTrustDialogOpen: boolean;
  isMcpApprovalDialogOpen: boolean;
  currentMcpApproval: PendingMcpServer | undefined;
  pendingMcpApprovals: PendingMcpServer[];
  mcpApprovalRemaining: number;
  isProjectHooksApprovalDialogOpen: boolean;
  pendingProjectHooks: PendingProjectHooks | undefined;
  isTrustedFolder: boolean | undefined;
  constrainHeight: boolean;
  ideContextState: IdeContext | undefined;
  showToolDescriptions: boolean;
  ctrlCPressedOnce: boolean;
  ctrlDPressedOnce: boolean;
  showEscapePrompt: boolean;
  elapsedTime: number;
  currentLoadingPhrase: string | undefined;
  historyRemountKey: number;
  messageQueue: string[];
  showAutoAcceptIndicator: ApprovalMode;
  // Quota-related state
  currentModel: string;
  contextFileNames: string[];
  availableTerminalHeight: number | undefined;
  useTerminalBuffer: boolean;
  /** Whether the VP scrollbar is shown (auto-hides while idle). */
  showScrollbar?: boolean;
  mainAreaWidth: number;
  staticAreaMaxItemHeight: number;
  staticExtraHeight: number;
  dialogsVisible: boolean;
  pendingHistoryItems: HistoryItemWithoutId[];
  stickyTodos: TodoItem[] | null;
  btwItem: HistoryItemBtw | null;
  setBtwItem: (item: HistoryItemBtw | null) => void;
  cancelBtw: () => void;
  nightly: boolean;
  branchName: string | undefined;
  /**
   * Active worktree session (from the `<sessionId>.worktree.json` sidecar).
   * Set when `enter_worktree` has been called, cleared when `exit_worktree`
   * removes the sidecar. Used by the Footer to display the worktree
   * indicator and by WorktreeExitDialog to know what to operate on.
   */
  activeWorktree: {
    slug: string;
    branch: string;
    path: string;
    originalCwd: string;
    originalBranch: string;
    originalHeadCommit: string;
    worktreeBase?: string;
  } | null;
  /** Visibility of WorktreeExitDialog (only shown when activeWorktree != null). */
  showWorktreeExitDialog: boolean;
  /**
   * P7-trigger: true while the current turn was steered toward the Workflow
   * tool by the `workflow` keyword. Drives the Footer `workflow active`
   * indicator; cleared when the turn returns to idle.
   */
  workflowKeywordActive: boolean;
  pendingPastes?: Map<string, string>;
  sessionStats: SessionStatsState;
  terminalWidth: number;
  terminalHeight: number;
  mainControlsRef: React.MutableRefObject<DOMElement | null>;
  voiceMicWarnedStatusRef: React.MutableRefObject<MicrophonePermission | null>;
  currentIDE: IdeInfo | null;
  startupIdeConnectionStatus: StartupIdeConnectionStatus;
  updateInfo: UpdateObject | null;
  showIdeRestartPrompt: boolean;
  ideTrustRestartReason: RestartReason;
  isRestarting: boolean;
  extensionsUpdateState: Map<string, ExtensionUpdateState>;
  activePtyId: number | undefined;
  embeddedShellFocused: boolean;
  // Welcome back dialog
  showWelcomeBackDialog: boolean;
  welcomeBackInfo: {
    hasHistory: boolean;
    lastPrompt?: string;
  } | null;
  welcomeBackChoice: 'continue' | 'restart' | null;
  // Subagent dialogs
  isSubagentCreateDialogOpen: boolean;
  isAgentsManagerDialogOpen: boolean;
  // Skills manager dialog (`/skills`)
  isSkillsManagerDialogOpen: boolean;
  // Extensions manager dialog
  isExtensionsManagerDialogOpen: boolean;
  // MCP dialog
  isMcpDialogOpen: boolean;
  // Hooks dialog
  isHooksDialogOpen: boolean;
  isStatsDialogOpen: boolean;
  // Feedback dialog
  isFeedbackDialogOpen: boolean;
  // Per-task token tracking
  taskStartTokens: number;
  taskStartStreamingChars: number;
  responseCandidateTokens: number;
  // Real-time token display: ref to streaming output char length (polled, not state)
  streamingResponseLengthRef: React.RefObject<number>;
  // True = receiving content (↓), false = waiting for API response (↑)
  isReceivingContent: boolean;
  // Session custom name (set via /rename)
  sessionName: string | null;
  setSessionName: (name: string | null) => void;
  // Prompt suggestion
  promptSuggestion: string | null;
  /**
   * Abort in-flight suggestion generation/speculation; intentionally preserves
   * `promptSuggestion` so the placeholder can restore it when the buffer is
   * emptied again.
   */
  abortPromptSuggestion: () => void;
  // Rewind selector
  isRewindSelectorOpen: boolean;
  rewindEscPending: boolean;
  // Artifact and diff dialogs
  isArtifactsDialogOpen: boolean;
  isDiffDialogOpen: boolean;
  // Swarm board TUI & worker forwarded approvals
  isSwarmBoardOpen?: boolean;
  forwardedSwarmApproval?: (ForwardedApproval & { approvalId?: string }) | null;
}

export const UIStateContext = createContext<UIState | null>(null);

export const useUIState = () => {
  const context = useContext(UIStateContext);
  if (!context) {
    throw new Error('useUIState must be used within a UIStateProvider');
  }
  return context;
};
