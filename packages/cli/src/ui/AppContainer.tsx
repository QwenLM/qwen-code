/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useMemo,
  useState,
  useCallback,
  useEffect,
  useRef,
  useLayoutEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { type DOMElement, useBoxMetrics } from 'ink';
import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import { App } from './App.js';
import { AppContext } from './contexts/AppContext.js';
import { UIStateContext, type UIState } from './contexts/UIStateContext.js';
import { VirtualViewportContext } from './contexts/VirtualViewportContext.js';
import {
  UIActionsContext,
  type UIActions,
} from './contexts/UIActionsContext.js';
import { ConfigContext } from './contexts/ConfigContext.js';
import type { Part } from '@google/genai';
import {
  type HistoryItem,
  type IndividualToolCallDisplay,
  ToolCallStatus,
  type HistoryItemWithoutId,
} from './types.js';
import type { RestoreOption } from './components/RewindSelector.js';
import { AuthState, MessageType, StreamingState } from './types.js';
import {
  type EditorType,
  type Config,
  type IdeInfo,
  type IdeContext,
  IdeClient,
  ideContextStore,
  createDebugLogger,
  describeDeliveryStatus,
  describeDropReason,
  PEER_ADMISSION_LIMITS,
  parseHeldExpiry,
  describeHoldCause,
  describePeerInboxFailure,
  flattenPeerLabel,
  getErrorMessage,
  getAllMemoryFilenames,
  ShellExecutionService,
  Storage,
  createInstructionsLoadedCallback,
  parseCron,
  readCronTasks,
  taskHasLegacyCondition,
  SessionEndReason,
  generatePromptSuggestion,
  logPromptSuggestion,
  PromptSuggestionEvent,
  logSpeculation,
  SpeculationEvent,
  resolveWorkflowSizeGuidelineSetting,
  type WorkflowSizeGuidelineSetting,
  startSpeculation,
  acceptSpeculation,
  abortSpeculation,
  type SpeculationState,
  IDLE_SPECULATION,
  ApprovalMode,
  ConditionalRulesRegistry,
  MCPDiscoveryState,
  ToolConfirmationOutcome,
  type WaitingToolCall,
  ToolNames,
  SendMessageType,
  clearWorktreeSession,
  restoreWorktreeContext,
  WorktreeRestoreRefusedError,
  GitWorktreeService,
  readWorktreeSessionMarker,
  isSessionRuntimeActive,
  worktreeBranchForSlug,
  type GoalTurnHost,
} from '@qwen-code/qwen-code-core';
import {
  applyCollapsePolicyAndSummary,
  buildResumedHistoryItems,
  computeResumedPromptCountSeed,
  computeResumedUserTurnCount,
} from './utils/resumeHistoryUtils.js';
import { buildWakeRepaint } from './utils/terminal-resize-reflow.js';
import { loadLowlight } from './utils/lowlightLoader.js';
import {
  getStickyTodos,
  getStickyTodosRenderKey,
} from './utils/todoSnapshot.js';
import type { TodoItem } from './components/TodoDisplay.js';
import { loadHierarchicalMemory } from '../config/config.js';
import {
  profileCheckpoint,
  finalizeStartupProfile,
} from '../utils/startupProfiler.js';
import {
  AppEvent,
  appEvents,
  type StartupIdeConnectionStatus,
} from '../utils/events.js';
import process from 'node:process';

/**
 * Window in which mcp-client-update events are coalesced before the cli calls
 * `setTools()`. Matches Claude Code's `MCP_BATCH_FLUSH_MS` (16 ≈ one 60Hz
 * frame). Smaller windows would refresh the model tool list more often
 * without user benefit; larger windows would let multiple servers settle
 * before the model sees them. 16ms is the sweet spot validated by Claude's
 * production deployment (see design.md § 8.3 + § 3.2 Round 2).
 */
const MCP_BATCH_FLUSH_MS = 16;

/**
 * Maximum time we keep the startup profile open waiting for MCP discovery to
 * settle. Slightly longer than the default 30s per-server discovery timeout
 * so a server that times out can still log its `outcome: failed` event into
 * the profile. After this cap the profile file is written regardless.
 */
const STARTUP_PROFILE_FINALIZE_CAP_MS = 35_000;
import { useHistory } from './hooks/useHistoryManager.js';
import { useMemoryMonitor } from './hooks/useMemoryMonitor.js';
import { useWakeRepaint } from './hooks/use-wake-repaint.js';
import type { MicrophonePermission } from './hooks/use-voice-input.js';
import { useThemeCommand } from './hooks/useThemeCommand.js';
import { useFeedbackDialog } from './hooks/useFeedbackDialog.js';
import { useAuthCommand } from './auth/useAuth.js';
import { useEditorSettings } from './hooks/useEditorSettings.js';
import { usePreferredEditor } from './hooks/usePreferredEditor.js';
import { useSettingsCommand } from './hooks/useSettingsCommand.js';
import {
  isInteractiveTerminal,
  shouldUseVirtualViewport,
} from './utils/terminal-buffer.js';
import { useModelCommand } from './hooks/useModelCommand.js';
import { useArenaCommand } from './hooks/useArenaCommand.js';
import { useApprovalModeCommand } from './hooks/useApprovalModeCommand.js';
import { useEffortCommand } from './hooks/use-effort-command.js';
import { useOutputStyleCommand } from './hooks/use-output-style-command.js';
import { useBranchCommand } from './hooks/useBranchCommand.js';
import { useResumeCommand } from './hooks/useResumeCommand.js';
import { useDeleteCommand } from './hooks/useDeleteCommand.js';
import { useSlashCommandProcessor } from './hooks/slashCommandProcessor.js';
import { getInteractiveModSession } from '../services/interactive-mod-session.js';
import { modBandInput } from './utils/mod-band-tree.js';
import { useDoublePress } from './hooks/useDoublePress.js';
import { rewindSession } from './utils/session-rewind.js';
import { isRewindableUserTurn } from './utils/historyMapping.js';
import { waitForGoalRuntime } from './utils/goal-runtime.js';
import { sanitizeTerminalLine } from './utils/textUtils.js';
import {
  useVimModeState,
  useVimModeActions,
} from './contexts/VimModeContext.js';
import { ThoughtExpandedProvider } from './contexts/ThoughtExpandedContext.js';
import { ToolDetailsExpandedProvider } from './contexts/ToolDetailsExpandedContext.js';
import { toggleInSet } from './utils/toggle-in-set.js';
import { useTerminalSize } from './hooks/useTerminalSize.js';
import { calculatePromptWidths } from './components/InputPrompt.js';
import { useStdin, useStdout } from 'ink';
import ansiEscapes from 'ansi-escapes';
import * as fs from 'node:fs';
import { basename } from 'node:path';
import {
  formatSessionWindowTitle,
  titleStatusPrefix,
  writeTerminalTitle,
} from './utils/windowTitle.js';
import { clearScreen } from '../utils/stdioHelpers.js';
import { useTextBuffer } from './components/shared/text-buffer.js';
import { useLogger } from './hooks/useLogger.js';
import {
  useLlmStream,
  type CancelSubmitInfo,
  type PeerMidTurnDrain,
} from './hooks/use-llm-stream.js';
import type { TrackedExecutingToolCall } from './hooks/useReactToolScheduler.js';
import { useVim } from './hooks/vim.js';
import {
  CONTEXT_FILES_ANNOUNCEMENT_PREFIX,
  consumesContextAnnouncementLatch,
  isBtwCommand,
  isContextFilesAnnouncement,
  isSlashCommand,
} from './utils/commandUtils.js';
import {
  resolveWorkflowIntent,
  type HumanPromptInput,
} from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  expandPendingPastePlaceholders,
  restorePasteDraft,
} from './utils/paste-placeholders.js';
import { buildWorkflowSizeGuidelineChangePrefix } from './utils/workflow-size-notice.js';
import { parseSlashCommand } from './commands/commands.js';
import { type LoadedSettings, SettingScope } from '../config/settings.js';
import { type InitializationResult } from '../core/initializer.js';
import { ExtensionRefreshState } from '../config/extension-refresh-state.js';
import { useFocus } from './hooks/useFocus.js';
import { useAwaySummary } from './hooks/useAwaySummary.js';
import { useBracketedPaste } from './hooks/useBracketedPaste.js';
import { useKeypress, type Key } from './hooks/useKeypress.js';
import { keyMatchers, Command } from './keyMatchers.js';
import { useLoadingIndicator } from './hooks/useLoadingIndicator.js';
import { useTerminalProgress } from './hooks/useTerminalProgress.js';
import { useProgramStatus } from './hooks/use-program-status.js';
import { useFolderTrust } from './hooks/useFolderTrust.js';
import { useMcpApproval } from './hooks/useMcpApproval.js';
import { useProjectHooksApproval } from './hooks/use-project-hooks-approval.js';
import { useIdeTrustListener } from './hooks/useIdeTrustListener.js';
import { type IdeIntegrationNudgeResult } from './IdeIntegrationNudge.js';
import { type CommandMigrationNudgeResult } from './CommandFormatMigrationNudge.js';
import { useCommandMigration } from './hooks/useCommandMigration.js';
import { migrateTomlCommands } from '../services/command-migration-tool.js';
import { sendNotification } from '../services/notificationService.js';
import { type UpdateObject } from './utils/updateCheck.js';
import { setUpdateHandler } from './handleAutoUpdate.js';
import { registerCleanup, runExitCleanup } from '../utils/cleanup.js';
import { exitCleanly } from '../utils/processUtils.js';
import {
  useMessageQueue,
  type QueuedPeerSteer,
  type QueuedUserSubmission,
  type UseMessageQueueReturn,
} from './hooks/useMessageQueue.js';
import { useAutoAcceptIndicator } from './hooks/useAutoAcceptIndicator.js';
import { useSessionStats } from './contexts/SessionContext.js';
import { useGitBranchName } from './hooks/useGitBranchName.js';
import { useWorktreeSession } from './hooks/useWorktreeSession.js';
import type { StatusLinePresetConfig } from './statusLinePresets.js';
import {
  useExtensionUpdates,
  useConfirmUpdateRequests,
  useSettingInputRequests,
  usePluginChoiceRequests,
} from './hooks/useExtensionUpdates.js';
import { useProviderUpdates } from './hooks/useProviderUpdates.js';
import { ShellFocusContext } from './contexts/ShellFocusContext.js';
import { ContextMenuProvider } from './context-menu/ContextMenuContext.js';
import {
  RenderModeProvider,
  type RenderMode,
} from './contexts/RenderModeContext.js';
import { TerminalOutputProvider } from './contexts/TerminalOutputContext.js';
import { useAgentViewState } from './contexts/AgentViewContext.js';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from './contexts/BackgroundTaskViewContext.js';
import { t } from '../i18n/index.js';
import { TUI_CHAT_RECORDING_FAILURE_MESSAGE } from '../nonInteractive/chat-recording-failure.js';
import { buildPermissionSuggestions } from '../nonInteractive/permission-suggestions.js';
import { useWelcomeBack } from './hooks/useWelcomeBack.js';
import { useDialogClose } from './hooks/useDialogClose.js';
import { useInitializationAuthError } from './hooks/useInitializationAuthError.js';
import { useSubagentCreateDialog } from './hooks/useSubagentCreateDialog.js';
import { useAgentsManagerDialog } from './hooks/useAgentsManagerDialog.js';
import { useSkillsManagerDialog } from './hooks/useSkillsManagerDialog.js';
import { useExtensionsManagerDialog } from './hooks/useExtensionsManagerDialog.js';
import { useMcpDialog } from './hooks/useMcpDialog.js';
import { useHooksDialog } from './hooks/useHooksDialog.js';
import { useStatsDialog } from './hooks/useStatsDialog.js';
import { useMemoryDialog } from './hooks/useMemoryDialog.js';
import { useAttentionNotifications } from './hooks/useAttentionNotifications.js';
import { getPendingBackgroundApprovals } from './components/background-view/BackgroundTasksPill.js';
import { buildTerminalNotification } from './hooks/useTerminalNotification.js';
import { useContextualTips } from './hooks/useContextualTips.js';
import { getTipHistory } from '../services/tips/index.js';
import { shouldShowBtwTip } from './utils/btw-tip.js';
import { restorePromptStash } from '../services/prompt-stash.js';
import { useRemoteInput } from '../remoteInput/RemoteInputContext.js';
import {
  usePeerInboxFailure,
  usePeerMessaging,
} from '../peerMessaging/PeerMessagingContext.js';
import {
  MAX_ACCEPTED_BACKLOG,
  PeerMidTurnBudget,
  peerMidTurnBudgetOf,
  type PeerMessaging,
  type PeerQueuedDelivery,
} from '../peerMessaging/peer-messaging.js';
import { PEER_MID_TURN_WINDOW_MS } from '@qwen-code/settings/config/mid-turn-constants.js';
import { inboundPolicyScope } from '../peerMessaging/inbound-policy-scope.js';
import { useDualOutput } from '../dualOutput/DualOutputContext.js';
import {
  requestConsentInteractive,
  requestConsentOrFail,
} from '../commands/extensions/consent.js';
import {
  findLastUserItemIndex,
  isSyntheticHistoryItem,
  itemsAfterAreOnlySynthetic,
  realUserPromptTexts,
} from './utils/historyUtils.js';
import {
  MAIN_CONTENT_HEIGHT_RESERVATION,
  STATIC_EXTRA_HEIGHT,
} from './utils/layoutUtils.js';
import { CTRL_EXIT_PROMPT_DURATION_MS } from './utils/platformConstants.js';

// Startup gate for the goal runtime: under session-writer lease contention
// getGoalRuntimeReady() can stay pending forever; bound it so the command
// registry still loads and the TUI stays usable (see waitForGoalRuntime).
const GOAL_RUNTIME_STARTUP_TIMEOUT_MS = 5_000;
const debugLogger = createDebugLogger('APP_CONTAINER');

export function isRenderModeToggleKey(key: Key): boolean {
  return (
    keyMatchers[Command.TOGGLE_RENDER_MODE](key) ||
    (key.name === 'm' && key.meta && !key.ctrl && !key.paste)
  );
}

export function getNextRenderMode(current: RenderMode): RenderMode {
  return current === 'render' ? 'raw' : 'render';
}

export function handleRenderModeToggleKey(
  key: Key,
  setRenderMode: Dispatch<SetStateAction<RenderMode>>,
): boolean {
  if (!isRenderModeToggleKey(key)) {
    return false;
  }

  setRenderMode(getNextRenderMode);
  return true;
}

function isToolExecuting(pendingHistoryItems: HistoryItemWithoutId[]) {
  return pendingHistoryItems.some((item) => {
    if (item && item.type === 'tool_group') {
      return item.tools.some(
        (tool) => ToolCallStatus.Executing === tool.status,
      );
    }
    return false;
  });
}

function isCompressionPending(pendingHistoryItems: HistoryItemWithoutId[]) {
  return pendingHistoryItems.some(
    (item) =>
      item.type === MessageType.COMPRESSION && item.compression.isPending,
  );
}

export function isInputActiveForState({
  isConfigInitialized,
  initError,
  isProcessing,
  hasPendingCompression,
  streamingState,
}: {
  isConfigInitialized: boolean;
  initError: unknown;
  isProcessing: boolean;
  hasPendingCompression: boolean;
  streamingState: StreamingState;
}) {
  return (
    isConfigInitialized &&
    !initError &&
    (!isProcessing || hasPendingCompression) &&
    (streamingState === StreamingState.Idle ||
      streamingState === StreamingState.Responding)
  );
}

export function shouldDrainMessageQueue({
  isConfigInitialized,
  streamingState,
  isProcessing,
  dialogsVisible,
  messageQueueLength,
}: {
  isConfigInitialized: boolean;
  streamingState: StreamingState;
  isProcessing: boolean;
  dialogsVisible: boolean;
  messageQueueLength: number;
}) {
  return (
    isConfigInitialized &&
    streamingState === StreamingState.Idle &&
    !isProcessing &&
    !dialogsVisible &&
    messageQueueLength > 0
  );
}

export function useQueuedSubmissionDrain({
  config,
  isConfigInitialized,
  streamingState,
  isProcessing,
  dialogsVisible,
  pendingSubmissionCount,
  getPendingSubmissionCount,
  popNextSubmission,
  enqueueGoalTurn,
  restoreMessages,
  restorePeerMessage,
  addHistoryItem,
  submitQuery,
  submissionInFlightRef,
  submissionSettledRevision,
  peerMessaging,
}: {
  config: Config;
  isConfigInitialized: boolean;
  streamingState: StreamingState;
  isProcessing: boolean;
  dialogsVisible: boolean;
  pendingSubmissionCount: number;
  getPendingSubmissionCount: UseMessageQueueReturn['getPendingSubmissionCount'];
  popNextSubmission: UseMessageQueueReturn['popNextSubmission'];
  enqueueGoalTurn: UseMessageQueueReturn['enqueueGoalTurn'];
  restoreMessages: UseMessageQueueReturn['restoreMessages'];
  restorePeerMessage: UseMessageQueueReturn['restorePeerMessage'];
  addHistoryItem: (item: HistoryItemWithoutId, timestamp: number) => number;
  submitQuery: ReturnType<typeof useLlmStream>['submitQuery'];
  submissionInFlightRef: RefObject<boolean>;
  submissionSettledRevision: number;
  peerMessaging?: PeerMessaging | null;
}) {
  const goalRuntimeSessionId = config.getSessionId();
  const [goalQueueRevision, setGoalQueueRevision] = useState(0);
  useEffect(() => {
    try {
      return config.getGoalRuntime().subscribe(() => {
        setGoalQueueRevision((revision) => revision + 1);
      });
    } catch {
      return undefined;
    }
  }, [config, goalRuntimeSessionId]);

  const queueDrainingRef = useRef(false);
  const admissionFailureRef = useRef<{
    pendingSubmissionCount: number;
    goalQueueRevision: number;
    streamingState: StreamingState;
    isProcessing: boolean;
    submissionSettledRevision: number;
  } | null>(null);
  const [queueDrainNonce, setQueueDrainNonce] = useState(0);
  useEffect(() => {
    if (queueDrainingRef.current || submissionInFlightRef.current) return;
    const admissionFailure = admissionFailureRef.current;
    if (admissionFailure) {
      if (pendingSubmissionCount === 0) {
        admissionFailureRef.current = null;
      } else if (
        pendingSubmissionCount <= admissionFailure.pendingSubmissionCount &&
        goalQueueRevision === admissionFailure.goalQueueRevision &&
        streamingState === admissionFailure.streamingState &&
        isProcessing === admissionFailure.isProcessing &&
        // A settle ends the turn the failed submission could not join;
        // without this an idle session parks the restored entry forever
        // while its sender holds a live 'delivered' receipt.
        submissionSettledRevision === admissionFailure.submissionSettledRevision
      ) {
        return;
      } else {
        admissionFailureRef.current = null;
      }
    }
    if (
      !shouldDrainMessageQueue({
        isConfigInitialized,
        streamingState,
        isProcessing,
        dialogsVisible,
        messageQueueLength: pendingSubmissionCount,
      })
    ) {
      return;
    }

    let goalControlMode: Parameters<typeof popNextSubmission>[0] = 'normal';
    try {
      const status = config.getGoalRuntime().getSnapshot().goal?.status;
      // Only an actively-running Goal holds ordinary input: while a Goal turn
      // is in flight the message can't be delivered, so it queues (criterion
      // #2). In paused/blocked/usage_limited nothing is running, so the queue
      // drains normally — holding input there stranded it until /goal clear.
      if (status === 'active') {
        goalControlMode = 'priority';
      }
    } catch {
      // Goal persistence can be disabled for this session.
    }
    const submission = popNextSubmission(goalControlMode);
    if (submission === null) return;
    if (
      submission.kind === 'peer' &&
      peerMessaging?.drainQueuedFrame(submission.delivery) === false
    ) {
      setQueueDrainNonce((nonce) => nonce + 1);
      return;
    }

    queueDrainingRef.current = true;
    let admissionFailed = false;
    const markAdmissionFailed = () => {
      admissionFailed = true;
      admissionFailureRef.current = {
        pendingSubmissionCount: getPendingSubmissionCount(),
        goalQueueRevision,
        streamingState,
        isProcessing,
        submissionSettledRevision,
      };
    };
    let request: Promise<void>;
    if (submission.kind === 'goal') {
      request = submitQuery(
        submission.continuationContext,
        SendMessageType.Goal,
        undefined,
        {
          goal: submission,
          onAdmissionFailed: () => {
            enqueueGoalTurn(submission);
            markAdmissionFailed();
          },
        },
      );
    } else if (submission.kind === 'peer') {
      // The pop settled the envelope out of the undecided set: it is on its
      // way to the model, so its 'delivered' receipt stands. A failed
      // admission or delivery below restores it, which tracks it back in.
      if (submission.delivery) {
        peerMessaging?.settleConsumedFrame(submission.delivery.msgId);
      }
      // Peer envelopes skip user-input preprocessing (slash/shell/@):
      // the text is peer-authored, so submit them on the Teammate send
      // type, whose early return exists for exactly this hazard. That
      // path suppresses the user bubble, so render the one-line
      // projection in its place — once: a failed admission restores the
      // entry and retries, and re-rendering would stack an identical
      // notification per retry while the model receives one message.
      if (!submission.displayed) {
        addHistoryItem(
          {
            type: MessageType.NOTIFICATION,
            text: submission.displayText,
            display: { peer: true },
          },
          Date.now(),
        );
      }
      request = submitQuery(
        submission.modelText,
        SendMessageType.Teammate,
        undefined,
        {
          // Every other Teammate submitter passes the projection: the
          // record stores it, and /resume falls back to the raw parts
          // (the full envelope) without it.
          notificationDisplayText: submission.displayText,
          onAdmissionFailed: () => {
            if (submission.delivery) {
              peerMessaging?.trackUndecidedFrame(submission.delivery);
            }
            restorePeerMessage(
              submission.modelText,
              submission.displayText,
              true,
              submission.delivery,
            );
            markAdmissionFailed();
          },
          onDeliveryFailed: () => {
            if (submission.delivery) {
              peerMessaging?.trackUndecidedFrame(submission.delivery);
            }
            restorePeerMessage(
              submission.modelText,
              submission.displayText,
              true,
              submission.delivery,
            );
            markAdmissionFailed();
          },
        },
      );
    } else {
      request = submitQuery(
        submission.modelText,
        SendMessageType.UserQuery,
        undefined,
        {
          userAdmission: { turnKey: submission.turnKey },
          displayText: submission.displayText,
          humanInput: submission.humanInput,
          ...(submission.promptHook
            ? { promptHook: submission.promptHook }
            : {}),
          ...(submission.hasUnknownInput ? { hasUnknownInput: true } : {}),
          ...(submission.pasteExpansions?.size
            ? { pasteExpansions: submission.pasteExpansions }
            : {}),
          ...(submission.submittedPrompt === undefined
            ? {}
            : { submittedPrompt: submission.submittedPrompt }),
          // Route on the intent recorded at submit time, not the live
          // shell-mode flag (#11626).
          ...(submission.shellMode === undefined
            ? {}
            : { shellMode: submission.shellMode }),
          onAdmissionFailed: () => {
            // Deferred until idle, the same recovery the direct /btw
            // path uses: admission failed because a turn is active.
            restoreMessages(
              [submission.modelText],
              submission.submittedPrompt,
              true,
              submission.shellMode,
              ...(submission.displayText !== undefined ||
              submission.humanInput !== undefined ||
              submission.promptHook !== undefined ||
              submission.pasteExpansions?.size
                ? ([
                    {
                      displayText: submission.displayText,
                      humanInput: submission.humanInput,
                      promptHook: submission.promptHook,
                      ...(submission.hasUnknownInput
                        ? { hasUnknownInput: true }
                        : {}),
                      ...(submission.pasteExpansions?.size
                        ? { pasteExpansions: submission.pasteExpansions }
                        : {}),
                    },
                  ] as const)
                : ([] as const)),
            );
            markAdmissionFailed();
          },
        },
      );
    }
    void Promise.resolve(request)
      .catch((error) => {
        debugLogger.warn('Queued submission failed during admission', error);
      })
      .finally(() => {
        queueDrainingRef.current = false;
        if (!admissionFailed) {
          setQueueDrainNonce((nonce) => nonce + 1);
        }
      });
  }, [
    config,
    dialogsVisible,
    enqueueGoalTurn,
    goalQueueRevision,
    getPendingSubmissionCount,
    isConfigInitialized,
    isProcessing,
    pendingSubmissionCount,
    peerMessaging,
    popNextSubmission,
    queueDrainNonce,
    restoreMessages,
    restorePeerMessage,
    addHistoryItem,
    streamingState,
    submissionInFlightRef,
    submissionSettledRevision,
    submitQuery,
  ]);
}

/**
 * Mid-turn delivery of accepted peer messages. Returns null when no drain may
 * be attempted — the feature is off, this session has no inbox, or the
 * window's allowance is zero.
 *
 * The budget is per receiving session: it counts against the session named by
 * `sessionId`, and is dropped when that id changes (`/clear`, `/resume`), so a
 * new session never inherits a throttle the previous one earned.
 *
 * The drain lives here rather than in the stream hook because only this side
 * holds the queue, the gate and the history API, and a peer batch needs all
 * three: re-check the recipient exactly as the idle drain does, render the
 * one-line attribution the raw-text steer channel cannot carry, and hand back
 * a restore that requeues the envelope still tagged `peer` — restoring without
 * the tag would put peer-authored text on the user preprocessing path.
 */
export function usePeerMidTurnDrain({
  peerMessaging,
  enabled,
  capacity,
  sessionId,
  drainPeerEntries,
  restorePeerEntries,
  firstMidTurnTakeablePeerDelivery,
  addHistoryItem,
}: {
  peerMessaging: PeerMessaging | null;
  enabled: boolean;
  capacity: number;
  sessionId: string;
  drainPeerEntries: (limit: number) => QueuedPeerSteer[];
  restorePeerEntries: (entries: QueuedPeerSteer[]) => void;
  firstMidTurnTakeablePeerDelivery: () => PeerQueuedDelivery | undefined;
  addHistoryItem: (item: HistoryItemWithoutId, timestamp: number) => number;
}): PeerMidTurnDrain | null {
  // Survives renders so the window keeps counting across them; created lazily
  // because a session that never takes peer messages should not hold one.
  const budgetRef = useRef<PeerMidTurnBudget | null>(null);
  // When the throttling notice was last shown, so a sustained flood earns one
  // line rather than one per envelope.
  const noticeAtRef = useRef(0);
  // AppContainer mounts once and `/clear` swaps the id in place, so the
  // session change has to be detected here rather than by remounting.
  const sessionIdRef = useRef(sessionId);
  if (sessionIdRef.current !== sessionId) {
    sessionIdRef.current = sessionId;
    budgetRef.current = null;
    noticeAtRef.current = 0;
  }

  // A zero allowance is mid-turn off, not mid-turn throttled: returning the
  // drain anyway would consume stale-pin frames and write a pause line every
  // window for deliveries that can never happen.
  if (!enabled || !peerMessaging || capacity <= 0) return null;

  const liveBudget = () => (budgetRef.current ??= new PeerMidTurnBudget());
  // The same recipient-pin answer `drainQueuedFrame` makes from the same
  // fields, so neither the pause notice nor the barrier can disagree with the
  // pop about deliverability: a broadcast (unpinned) envelope is genuinely
  // held by the window and still owes its notice, while a stale-pinned one
  // the pop would reject as misaddressed never promises a delivery.
  const deliverablePin = (delivery: PeerQueuedDelivery) =>
    delivery.toSessionId === undefined ||
    delivery.toSessionId === sessionIdRef.current;
  const drain: PeerMidTurnDrain = (options) => {
    const budget = liveBudget();
    // Once per window: silent throttling is the symptom this feature exists
    // to fix, and a per-envelope notice would let a flood write history. No
    // sender is named — the count is this session's total.
    const writePauseNotice = (noticeAt: number) => {
      // A stepped-back host clock re-arms the throttle rather than silencing
      // it: a stamp from the future would keep the delta below the window
      // indefinitely, and the throttled user loses exactly the line that
      // tells them they are being throttled.
      if (noticeAt < noticeAtRef.current) {
        noticeAtRef.current = 0;
      }
      if (noticeAt - noticeAtRef.current >= PEER_MID_TURN_WINDOW_MS) {
        noticeAtRef.current = noticeAt;
        // Deliberately not peer-styled: this is the session talking about
        // itself, not an incoming envelope.
        addHistoryItem(
          {
            type: MessageType.NOTIFICATION,
            text: `Peer mid-turn delivery is paused for this window (${capacity} allowed); peer messages still arrive when the turn ends.`,
          },
          noticeAt,
        );
      }
    };
    // Read-only peek before the pop: once the window's allowance is spent,
    // every boundary would otherwise run a full pop → stale-pin → restore
    // round trip for an envelope this drain cannot pay for. The refusal still
    // owes the user an explanation — once per window, and only while an
    // envelope the popper could actually take is waiting. One outside the
    // leading run, or one the sender marked "next", was never this drain's to
    // deliver, so printing the window's number over it blames a throttle that
    // was never eligible; and since the boundary calls this drain every tool
    // round, a spent window with nothing takeable queued stays silent.
    if (!budget.hasAllowance(Date.now(), capacity)) {
      const waiting = firstMidTurnTakeablePeerDelivery();
      if (waiting !== undefined && deliverablePin(waiting)) {
        writePauseNotice(Date.now());
      }
      return null;
    }
    // The boundary captured its barrier verdict before the await gap between
    // the steer drain and this pop and hands it back here; when it said "not
    // this boundary", do not re-derive a second answer from the budget — a
    // window rollover inside the gap could flip the verdict and let the
    // envelope overtake the user text the no-barrier steer drain just
    // released. Leaving it queued defers it to the next boundary or the idle
    // drain: "later", never "lost".
    if (options?.barriered === false) return null;
    // One envelope per boundary, and the caller no longer chooses the batch
    // size — so there is no unpaid remainder for this drain to hand back.
    const taken = drainPeerEntries(1);
    if (taken.length === 0) return null;
    // The take settled the envelope out of the undecided set: it left the
    // queue toward this boundary's submission, so its 'delivered' receipt
    // stands. A rejected pin below consumes it for good; a failed
    // tryConsume or settlement restores it, which tracks it back in.
    for (const { delivery } of taken) {
      if (delivery) peerMessaging.settleConsumedFrame(delivery.msgId);
    }
    const [entry] = taken;
    if (peerMessaging.drainQueuedFrame(entry.delivery) === false) {
      // Stale recipient pin: drainQueuedFrame sends the `misaddressed` receipt
      // itself, so this envelope is consumed rather than deferred, and it costs
      // no delivery allowance.
      return null;
    }
    if (!budget.tryConsume(Date.now(), capacity)) {
      // The peek above said this could be paid for; only a host clock stepping
      // back between the two calls revives a stamp and makes that false. The
      // idle drain stays the guaranteed fallback, so put the envelope back
      // rather than drop it — "no budget" must mean "later", never "lost".
      for (const { delivery } of taken) {
        if (delivery) peerMessaging.trackUndecidedFrame(delivery);
      }
      restorePeerEntries(taken);
      return null;
    }
    // The `displayed` marker keeps a retry from stacking an identical line
    // while the model still receives one message.
    if (!entry.displayed) {
      addHistoryItem(
        {
          type: MessageType.NOTIFICATION,
          text: entry.displayText,
          display: { peer: true },
        },
        Date.now(),
      );
      entry.displayed = true;
    }
    let settled = false;
    return {
      entries: taken.map(({ modelText, displayText }) => ({
        modelText,
        displayText,
      })),
      restore: () => {
        if (settled) return;
        settled = true;
        // The settlement failed before the model saw anything, so the
        // envelope is undecided again — back into the queue and back into
        // the corrective-receipt set.
        for (const { delivery } of taken) {
          if (delivery) peerMessaging.trackUndecidedFrame(delivery);
        }
        restorePeerEntries(taken);
        // Nothing reached the model, so the allowance was never spent.
        budget.refund(taken.length);
      },
    };
  };
  // The boundary asks this before it lets the steer barrier hold user text
  // behind an envelope: same budget, same queue, same instant, so the barrier
  // and the pop can never disagree about what this boundary delivers. The
  // recipient pin is part of that answer — an envelope `drainQueuedFrame`
  // would reject as misaddressed delivers nothing at this boundary, so it is
  // not a barrier; the pop still consumes it and sends the receipt.
  drain.eligible = () => {
    if (!liveBudget().hasAllowance(Date.now(), capacity)) return false;
    const delivery = firstMidTurnTakeablePeerDelivery();
    if (delivery === undefined) return false;
    // The same decision `drainQueuedFrame` makes from the same fields, so the
    // barrier and the pop cannot disagree about the pin either. The id is the
    // live one both sides read: the container wires the same
    // `config.getSessionId()` getter into the peer messaging and passes it
    // here as `sessionId`. (`drainQueuedFrame` also delivers when its getter
    // is absent; that branch cannot arise in this hook.)
    return deliverablePin(delivery);
  };
  return drain;
}

export function getSpeculativeToolResult(response: unknown): {
  text: string;
  status: ToolCallStatus;
} {
  const responseRecord =
    typeof response === 'object' && response
      ? (response as Record<string, unknown>)
      : undefined;
  const hasError =
    responseRecord !== undefined &&
    Object.prototype.hasOwnProperty.call(responseRecord, 'error');
  const result = responseRecord
    ? (responseRecord[hasError ? 'error' : 'output'] ??
      JSON.stringify(responseRecord))
    : String(response ?? '');
  return {
    text: String(result),
    status: hasError ? ToolCallStatus.Error : ToolCallStatus.Success,
  };
}

/**
 * Builds the tool display rows for an accepted speculation.
 *
 * Extracted from the submit handler so the fourth `IndividualToolCallDisplay`
 * builder is unit-testable like its siblings (`mapToDisplay`, the resume path,
 * the agent-view adapter) — in particular that it carries the raw `args` that
 * `ui.showToolCallArgs` renders.
 */
export function buildSpeculativeToolDisplays(
  toolCalls: Part[],
  toolResults: Part[],
): IndividualToolCallDisplay[] {
  return toolCalls.map((tc, i) => {
    const name = tc.functionCall?.name ?? 'unknown';
    const args = (tc.functionCall?.args ?? {}) as Record<string, unknown>;
    const resp = toolResults[i]?.functionResponse?.response;
    const speculativeResult = getSpeculativeToolResult(resp);
    return {
      callId: `spec-${name}-${i}`,
      name,
      description:
        Object.entries(args)
          .map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`)
          .join(', ') || name,
      // Carried like the live, resume and agent-view builders so
      // `ui.showToolCallArgs` renders the args row for an accepted
      // speculation too.
      args,
      resultDisplay: speculativeResult.text.slice(0, 500),
      status: speculativeResult.status,
      confirmationDetails: undefined,
    };
  });
}

function getResponseCandidateTokens(
  pendingLlmHistoryItems: HistoryItemWithoutId[],
): number {
  let tokens = 0;

  for (const item of pendingLlmHistoryItems) {
    if (item.type !== 'tool_group') {
      continue;
    }

    for (const tool of item.tools) {
      const display = tool.resultDisplay;
      if (
        typeof display === 'object' &&
        display !== null &&
        'type' in display &&
        display.type === 'task_execution' &&
        'tokenCount' in display &&
        typeof display.tokenCount === 'number'
      ) {
        tokens += display.tokenCount;
      }
    }
  }

  return tokens;
}

function useStableStickyTodos(todos: TodoItem[] | null): TodoItem[] | null {
  const renderKey = getStickyTodosRenderKey(todos);
  const stableTodosRef = useRef<{
    renderKey: string;
    todos: TodoItem[] | null;
  } | null>(null);

  if (stableTodosRef.current?.renderKey !== renderKey) {
    stableTodosRef.current = { renderKey, todos };
  }

  return stableTodosRef.current.todos;
}

// Exported for tests. Given a newest-first list of messages, return a list
// with duplicates removed, keeping the first (newest) occurrence of each.
export function dedupeNewestFirst(messages: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const msg of messages) {
    if (!seen.has(msg)) {
      seen.add(msg);
      result.push(msg);
    }
  }
  return result;
}

export function mergeStartupWarnings(
  currentWarnings: readonly string[],
  nextWarnings: readonly string[],
): string[] {
  return [...new Set([...currentWarnings, ...nextWarnings])];
}

export function getScheduledTasksStartupWarning(
  activeTaskCount: number,
): string | null {
  if (activeTaskCount < 1) return null;
  const taskLabel = activeTaskCount === 1 ? 'task' : 'tasks';
  // `/loop list` comes from the bundled loop skill (registered as a slash
  // command by BundledSkillLoader), not from the built-in command set, so
  // it can be absent (bare mode, skills.disabled). Flag the skill in the
  // wording so the recommendation stays interpretable when /loop is not
  // registered in this session.
  return `${activeTaskCount} active scheduled ${taskLabel}. Run /loop list (loop skill) to inspect.`;
}

export function countActiveScheduledTasks(
  tasks: Awaited<ReturnType<typeof readCronTasks>>,
): number {
  return tasks.filter((task) => {
    if (task.enabled === false || taskHasLegacyCondition(task)) return false;
    try {
      parseCron(task.cron);
      return true;
    } catch {
      return false;
    }
  }).length;
}

/**
 * Whether the skill-review dialog should auto-open. Exported for tests.
 *
 * Auto-open requires an undismissed pending batch while the app is idle, the
 * auto-skill feature enabled (live flag — the dialog's turn-off must keep the
 * batch from re-popping, while re-enabling from /memory lets it resurface),
 * and /memory itself closed (the review dialog must not pop over the dialog
 * where the flag is being toggled).
 */
export function shouldAutoOpenSkillReview(args: {
  pending: UIState['skillReviewPending'];
  streamingState: StreamingState;
  isMemoryDialogOpen: boolean;
  autoSkillEnabled: boolean;
  dismissedTaskIds: ReadonlySet<string>;
}): boolean {
  return (
    args.pending !== null &&
    args.pending.skills.length > 0 &&
    args.streamingState === StreamingState.Idle &&
    !args.isMemoryDialogOpen &&
    args.autoSkillEnabled &&
    !args.dismissedTaskIds.has(args.pending.taskId)
  );
}

interface AppContainerProps {
  config: Config;
  settings: LoadedSettings;
  startupWarnings?: string[];
  version: string;
  initializationResult: InitializationResult;
  initialUseVirtualViewport?: boolean;
  extensionRefreshState?: ExtensionRefreshState;
  /**
   * VP wake/SIGCONT repaint: clear the viewport and replay the last frame
   * (Ink skips unchanged-output redraws, so a bare clear would blank the
   * screen). Absent under QWEN_CODE_LEGACY_RESIZE_ERASE: the VP wake path
   * stays write-free (static remount bump only), matching pre-PR behavior.
   */
  repaintViewport?: () => void;
}

/**
 * The fraction of the terminal width to allocate to the shell.
 * This provides horizontal padding.
 */
const SHELL_WIDTH_FRACTION = 0.89;

/**
 * The number of lines to subtract from the available terminal height
 * for the shell. This provides vertical padding and space for other UI elements.
 */
const SHELL_HEIGHT_PADDING = 10;

export const AppContainer = (props: AppContainerProps) => {
  const {
    settings,
    config,
    initializationResult,
    initialUseVirtualViewport,
    repaintViewport,
  } = props;
  const extensionRefreshState = useMemo(
    () => props.extensionRefreshState ?? new ExtensionRefreshState(),
    [props.extensionRefreshState],
  );
  const historyManager = useHistory(config.getSessionId());
  const addHistoryItem = historyManager.addItem;
  useEffect(
    () =>
      getInteractiveModSession(config)?.subscribe((text) => {
        addHistoryItem({ type: MessageType.INFO, text }, Date.now());
      }),
    [config, addHistoryItem],
  );
  // `useHistory()` returns a fresh memoized object whenever `history` changes,
  // so depending on `historyManager` directly inside event-handler callbacks
  // would rebuild them on every message. Mirror history into a ref so
  // handlers can read the latest snapshot at call time without reactive deps.
  const historyRef = useRef(historyManager.history);
  historyRef.current = historyManager.history;
  useMemoryMonitor(historyManager);
  const [debugMessage, setDebugMessage] = useState<string>('');
  const [quittingMessages, setQuittingMessages] = useState<
    HistoryItem[] | null
  >(null);
  const [themeError, setThemeError] = useState<string | null>(
    initializationResult.themeError,
  );
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [embeddedShellFocused, setEmbeddedShellFocused] = useState(false);

  const [memoryFileCount, setMemoryFileCount] = useState<number>(
    initializationResult.memoryFileCount,
  );
  const [shellModeActive, setShellModeActive] = useState(false);
  const [modelSwitchedFromQuotaError, setModelSwitchedFromQuotaError] =
    useState<boolean>(false);
  const [historyRemountKey, setHistoryRemountKey] = useState(0);
  const [updateInfo, setUpdateInfo] = useState<UpdateObject | null>(null);
  const [isTrustedFolder, setIsTrustedFolder] = useState<boolean | undefined>(
    config.isTrustedFolder(),
  );

  const extensionManager = config.getExtensionManager();

  const { addConfirmUpdateExtensionRequest, confirmUpdateExtensionRequests } =
    useConfirmUpdateRequests();

  const { addSettingInputRequest, settingInputRequests } =
    useSettingInputRequests();

  const { addPluginChoiceRequest, pluginChoiceRequests } =
    usePluginChoiceRequests();

  extensionManager.setRequestConsent(
    requestConsentOrFail.bind(null, (description) =>
      requestConsentInteractive(description, addConfirmUpdateExtensionRequest),
    ),
  );

  extensionManager.setRequestChoicePlugin(
    (marketplace) =>
      new Promise<string>((resolve, reject) => {
        addPluginChoiceRequest({
          marketplaceName: marketplace.name,
          plugins: marketplace.plugins.map((p) => ({
            name: p.name,
            description: p.description,
          })),
          onSelect: (pluginName) => {
            resolve(pluginName);
          },
          onCancel: () => {
            reject(new Error('Plugin selection cancelled'));
          },
        });
      }),
  );

  extensionManager.setRequestSetting(
    (setting) =>
      new Promise<string>((resolve, reject) => {
        addSettingInputRequest({
          settingName: setting.name,
          settingDescription: setting.description,
          sensitive: setting.sensitive ?? false,
          onSubmit: (value) => {
            resolve(value);
          },
          onCancel: () => {
            reject(new Error('Setting input cancelled'));
          },
        });
      }),
  );

  const {
    extensionsUpdateState,
    extensionsUpdateStateInternal,
    dispatchExtensionStateUpdate,
  } = useExtensionUpdates(
    extensionManager,
    historyManager.addItem,
    config.getWorkingDir(),
  );

  const { providerUpdateRequest } = useProviderUpdates(
    settings,
    config,
    historyManager.addItem,
  );

  const [isTrustDialogOpen, setTrustDialogOpen] = useState(false);
  const openTrustDialog = useCallback(() => setTrustDialogOpen(true), []);
  const closeTrustDialog = useCallback(() => setTrustDialogOpen(false), []);

  const [isPermissionsDialogOpen, setPermissionsDialogOpen] = useState(false);
  const openPermissionsDialog = useCallback(
    () => setPermissionsDialogOpen(true),
    [],
  );
  const closePermissionsDialog = useCallback(
    () => setPermissionsDialogOpen(false),
    [],
  );

  const [currentModel, setCurrentModel] = useState(() => config.getModel());

  const [isConfigInitialized, setConfigInitialized] = useState(false);

  const [pastUserMessages, setPastUserMessages] = useState<readonly string[]>(
    [],
  );
  const [pastUserMessagesVersion, setPastUserMessagesVersion] = useState(0);
  const refreshPastUserMessages = useCallback(() => {
    setPastUserMessagesVersion((prev) => prev + 1);
  }, []);

  // Ctrl+O / Alt+T inline expansion toggle for thinking blocks (expands all at once).
  const [thoughtExpanded, setThoughtExpanded] = useState(false);
  // Per-thought inline expansion: head ids the user expanded by clicking the
  // collapsed thinking line (VP mode). Replaces the old full-screen viewer —
  // the thought expands in place and scrolls with the conversation.
  const [expandedThoughtHeadIds, setExpandedThoughtHeadIds] = useState<
    ReadonlySet<number>
  >(() => new Set<number>());
  const toggleThoughtExpanded = useCallback((headId: number) => {
    setExpandedThoughtHeadIds((prev) => toggleInSet(prev, headId));
  }, []);

  const [expandedToolBatchIds, setExpandedToolBatchIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const toggleToolBatch = useCallback((batchId: string) => {
    setExpandedToolBatchIds((prev) => toggleInSet(prev, batchId));
  }, []);

  // Terminal and layout hooks
  const { columns: terminalWidth, rows: terminalHeight } = useTerminalSize();
  const { stdin, setRawMode } = useStdin();
  const { stdout } = useStdout();

  // Raw write function for terminal escape sequences.
  // Uses process.stdout directly instead of Ink's useStdout() because
  // standard Ink v6.2.3 proxies stdout writes through its rendering
  // pipeline, which can corrupt binary escape sequences (OSC, DCS).
  const writeRaw = useCallback((data: string) => {
    process.stdout.write(data);
  }, []);

  // Terminal notification helpers (constructed directly, not via context)
  const terminal = useMemo(
    () => buildTerminalNotification(writeRaw),
    [writeRaw],
  );

  // Additional hooks moved from App.tsx
  const {
    stats: sessionStats,
    startNewSession,
    seedPromptCount,
  } = useSessionStats();
  const logger = useLogger(config.storage, sessionStats.sessionId);
  const worktreeSession = useWorktreeSession(config);
  const branchName = useGitBranchName(
    worktreeSession?.worktreePath ?? config.getTargetDir(),
  );
  const [showWorktreeExitDialog, setShowWorktreeExitDialog] = useState(false);
  useEffect(() => {
    config.setWorkflowKeywordTriggerEnabled?.(
      settings.merged.ui?.disableWorkflowKeywordTrigger !== true,
    );
  }, [config, settings.merged.ui?.disableWorkflowKeywordTrigger]);
  /**
   * One-shot worktree restore reminder for the TUI path. Set during
   * `--resume` when the persisted sidecar names a live worktree, then
   * consumed and cleared by `handleFinalSubmit` on the user's first
   * prompt — same shape as ACP `Session.pendingWorktreeNotice` and
   * headless's `<system-reminder>` prefix. Without this, the resumed
   * model would see an INFO history item in the TUI but never receive
   * the reminder in the next API request, leaving it free to edit the
   * parent checkout. (PR #4174 review #3259975249.)
   */
  const pendingWorktreeNoticeRef = useRef<string | null>(null);
  // The size guideline the model was last told about; null until the first
  // prompt, when the startup value (the one in the tool description) applies.
  const announcedWorkflowSizeGuidelineRef =
    useRef<WorkflowSizeGuidelineSetting | null>(null);
  // One-shot announcement of the context files (QWEN.md / context.fileName)
  // attached to the system prompt, shown alongside the first real prompt so
  // users can verify discovery (e.g., catch typos in context.fileName)
  // without digging into debug logs (#5267).
  const contextFilesAnnouncedRef = useRef(false);
  // /clear and other same-process session switches wipe the emitted INFO
  // item without remounting this component while context files stay
  // attached, so re-arm the latch for the new session's first prompt.
  useEffect(() => {
    contextFilesAnnouncedRef.current = false;
  }, [sessionStats.sessionId]);
  // Wrap loadHistory to reconcile the announcement latch after any history
  // replacement (rewind, /restore, /resume of the current session). If the
  // restored history contains a context-files announcement the latch is
  // consumed (prevents duplicates); otherwise it's armed (allows
  // re-announcement). This covers /restore and same-id /resume, which the
  // sessionId effect does not catch because the id is unchanged.
  // Destructure loadHistory so the useCallback can depend on the function
  // (stable, empty-deps) instead of the whole historyManager object, whose
  // identity changes on every history mutation — passing the wrapper into
  // useSlashCommandProcessor would otherwise put `history` back into the
  // commandContext useMemo deps (the historyRef pattern exists to avoid
  // exactly that).
  const { loadHistory: rawLoadHistory } = historyManager;
  const loadHistoryWithLatchReconciliation = useCallback(
    (newHistory: HistoryItem[], ...owner: [sessionId?: string]) => {
      rawLoadHistory(newHistory, ...owner);
      contextFilesAnnouncedRef.current = newHistory.some(
        isContextFilesAnnouncement,
      );
    },
    [rawLoadHistory],
  );
  const activeWorktree = useMemo(
    () =>
      worktreeSession
        ? {
            slug: worktreeSession.slug,
            branch: worktreeSession.worktreeBranch,
            path: worktreeSession.worktreePath,
            originalCwd: worktreeSession.originalCwd,
            originalBranch: worktreeSession.originalBranch,
            originalHeadCommit: worktreeSession.originalHeadCommit,
            worktreeBase: worktreeSession.worktreeBase,
          }
        : null,
    [worktreeSession],
  );

  // Layout measurements
  const mainControlsRef = useRef<DOMElement>(null);
  // Dedup for the voice mic-permission notice. Held here rather than in
  // Composer because dialogs (tool approvals, auth, settings) swap Composer
  // out of the layout; a ref held there would reset on each swap and the
  // notice would repeat on the next recording.
  const voiceMicWarnedStatusRef = useRef<MicrophonePermission | null>(null);
  const lastTitleRef = useRef<string | null>(null);
  const [startupWarnings, setStartupWarnings] = useState(
    () => props.startupWarnings || [],
  );

  // Prefetch the lowlight chunk on mount so the dynamic import is already
  // in flight before the first code block needs colorizing. Without this
  // kick-off, code blocks committed to ink's append-only <Static> region
  // before the import resolves stay plain text for the rest of the session
  // — Static can only be re-rendered via `refreshStatic`, which is not
  // wired to lowlight load completion. Common reachable paths: short
  // `--prompt -p` runs that finalize quickly, Ctrl+C-cancelled first turns,
  // and the first-paint history replay on `--resume`. Firing the load
  // from mount keeps the startup parse-cost win (V8 still parses off the
  // critical path) while restoring the "first paint sees a loaded
  // instance" guarantee. Errors are silently swallowed; CodeColorizer
  // already falls back to plain text on miss.
  useEffect(() => {
    void loadLowlight().catch((err) => {
      // The loader caches rejection with a cooldown (see
      // `LOWLIGHT_RETRY_COOLDOWN_MS` / `lowlightLastFailureAt` in
      // `lowlightLoader.ts`). This useEffect runs once on mount, so this
      // catch fires at most once per session regardless. Log to the debug
      // channel so a degraded syntax-highlight state (corrupted install,
      // missing chunk) leaves a breadcrumb without spamming the user's
      // TTY — `CodeColorizer` already falls back to plain text.
      debugLogger.warn(
        `Failed to load lowlight chunk; code blocks will render as plain text: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }, []);

  // Initialize config (runs once on mount)
  useEffect(() => {
    (async () => {
      profileCheckpoint('config_initialize_start');
      await config.initialize();
      // Bound the goal-runtime gate: under session-writer lease contention
      // (a crashed/sibling process holding the lease) getGoalRuntimeReady()
      // never settles, which used to hang startup here and leave the command
      // registry empty — every slash command, even /quit, came back
      // "Unknown command". After the timeout we proceed with goal features
      // degraded rather than an unusable TUI.
      const goalRuntimeReady = await waitForGoalRuntime(config, {
        timeoutMs: GOAL_RUNTIME_STARTUP_TIMEOUT_MS,
      });
      if (!goalRuntimeReady) {
        debugLogger.warn(
          `Goal runtime did not settle within ${GOAL_RUNTIME_STARTUP_TIMEOUT_MS}ms ` +
            '(session writer lease contention?); continuing with goal features degraded.',
        );
      }
      let activeScheduledTaskCount = 0;
      if (config.isCronEnabled()) {
        // Count durable tasks read from disk only. The in-memory scheduler
        // is structurally empty at this point: enableDurable() — the only
        // TUI path that loads durable jobs into the scheduler — is gated
        // on isConfigInitialized, which this same effect sets only below,
        // and session-only jobs cannot exist before input is enabled.
        try {
          const durableTasks = await readCronTasks(config.getProjectRoot());
          activeScheduledTaskCount = countActiveScheduledTasks(durableTasks);
        } catch (error) {
          debugLogger.warn(
            `Failed to read scheduled tasks at startup: ${error}`,
          );
        }
      }
      const scheduledTasksWarning = getScheduledTasksStartupWarning(
        activeScheduledTaskCount,
      );
      setStartupWarnings((currentWarnings) =>
        mergeStartupWarnings(
          currentWarnings,
          goalRuntimeReady
            ? config.getWarnings()
            : [
                ...config.getWarnings(),
                `Goal features are degraded: the goal runtime did not settle within ${GOAL_RUNTIME_STARTUP_TIMEOUT_MS}ms at startup.`,
              ],
        ),
      );
      profileCheckpoint('config_initialize_end');
      setConfigInitialized(true);
      profileCheckpoint('input_enabled');
      // Profile finalize is intentionally NOT here. With PR-A's background
      // MCP discovery, MCP-related events (`mcp_server_ready:*`,
      // `mcp_first_tool_registered`, `mcp_all_servers_settled`,
      // `gemini_tools_updated`) arrive AFTER `input_enabled`. The dedicated
      // `useEffect` below (gated by `configInitialized`) defers finalize
      // until MCP discovery settles or the 35s hard cap elapses — that way
      // the profile captures the full MCP timeline without holding back
      // the user-facing TTI.

      // Phase D-1: when launched with --worktree, llm.tsx stashes a
      // one-shot notice on Config. Consume it here so it surfaces in the
      // transcript AND gets injected into the next user prompt. This
      // wins over the Phase C resume-restore path below — startup beats
      // resume on the same prompt.
      const startupWorktreeNotice =
        config.consumePendingStartupWorktreeNotice();
      if (startupWorktreeNotice) {
        historyManager.addItem(
          { type: MessageType.INFO, text: startupWorktreeNotice },
          Date.now(),
        );
        pendingWorktreeNoticeRef.current = startupWorktreeNotice;
      }

      const resumedSessionData = config.getResumedSessionData();
      if (resumedSessionData) {
        const rawItems = buildResumedHistoryItems(resumedSessionData, config);
        const collapseOnResume =
          settings.merged.ui?.history?.collapseOnResume ?? false;
        const collapsePreviewCount =
          settings.merged.ui?.history?.collapsePreviewCount ?? 0;

        const historyItems = applyCollapsePolicyAndSummary(
          rawItems,
          collapseOnResume,
          collapsePreviewCount,
        );
        loadHistoryWithLatchReconciliation(historyItems, config.getSessionId());

        // Seed past identities already claimed by the resumed transcript.
        seedPromptCount(
          computeResumedPromptCountSeed(
            resumedSessionData.conversation.messages,
            config.getSessionId(),
          ),
          computeResumedUserTurnCount(resumedSessionData.conversation.messages),
        );
      }

      // Restore the transcript before Mod diagnostics, without making input
      // or Mod startup wait for asynchronous session recovery. Reply and
      // thinking rows are offered only where the viewport can draw a committed
      // row again; the terminal scrollback cannot.
      void getInteractiveModSession(config)
        ?.initialize(
          useTerminalBuffer
            ? ['AbovePrompt', 'AssistantMessage', 'Thinking']
            : ['AbovePrompt'],
          { prompts: true, runsPrompts: true },
        )
        .catch(() => {});

      if (resumedSessionData) {
        const recovered = await config.loadPausedBackgroundAgents(
          config.getSessionId(),
        );
        if (recovered.length > 0) {
          historyManager.addItem(
            {
              type: MessageType.INFO,
              text: config
                .getBackgroundAgentResumeService()
                .buildRecoveredBackgroundAgentsNotice(recovered.length),
            },
            Date.now(),
          );
        }

        // Restore session name tag from custom title
        const title = config
          .getSessionService()
          .getSessionTitle(config.getSessionId());
        if (title) {
          setSessionName(title);
        }

        // Restore worktree context (shared logic — headless and ACP use
        // the same helper). Stale sidecars get cleaned up; live ones
        // produce an INFO message the model sees on the next turn.
        // Skipped when Phase D-1 already injected a --worktree startup
        // notice above (startup wins over resume on the same prompt).
        if (!startupWorktreeNotice && !config.getShellExecutionSandbox?.()) {
          try {
            const sessionPath = config
              .getSessionService()
              .getWorktreeSessionPath(config.getSessionId());
            const restored = await restoreWorktreeContext(
              sessionPath,
              (err) => {
                // An ownership refusal means the session loads WITHOUT its
                // worktree binding — the model is never told the worktree
                // exists, so later edits land in the original checkout.
                // That must be visible, not a debug line.
                if (err instanceof WorktreeRestoreRefusedError) {
                  historyManager.addItem(
                    { type: MessageType.WARNING, text: err.message },
                    Date.now(),
                  );
                  return;
                }
                // eslint-disable-next-line no-console
                console.debug('worktree session restore warning:', err);
              },
              config.getSessionId(),
              config.getWorktreeRoot?.(),
            );
            if (restored.contextMessage) {
              // UI: show the notice in the transcript so the user knows.
              historyManager.addItem(
                { type: MessageType.INFO, text: restored.contextMessage },
                Date.now(),
              );
              // Model: queue the notice for one-shot injection into the
              // next user prompt (consumed by handleFinalSubmit). The INFO
              // history item alone is UI-only — the model never sees it,
              // so without this it could resume editing the parent
              // checkout despite the user seeing the worktree path.
              pendingWorktreeNoticeRef.current = restored.contextMessage;
            }
          } catch (error) {
            // Best-effort: failures here only affect UI hint visibility,
            // not the resumed conversation itself.
            // eslint-disable-next-line no-console
            console.debug('worktree session restore failed:', error);
          }
        }
      }

      // Add this after resume restoration because loadHistory replaces the
      // current transcript. The notice should be visible in both fresh and
      // resumed sessions whenever durable scheduling is enabled.
      if (scheduledTasksWarning) {
        historyManager.addItem(
          {
            type: MessageType.WARNING,
            text: scheduledTasksWarning,
          },
          Date.now(),
        );
      }
    })().catch((error: unknown) => {
      getInteractiveModSession(config)?.failStartup(error);
      debugLogger.error('Failed to initialize session:', error);
      historyManager.addItem(
        {
          type: MessageType.ERROR,
          text: `Failed to initialize session: ${sanitizeTerminalLine(getErrorMessage(error)).slice(0, 2000)}`,
        },
        Date.now(),
      );
    });

    // Register SessionEnd cleanup for process exit
    registerCleanup(async () => {
      try {
        await config
          .getHookSystem()
          ?.fireSessionEndEvent(SessionEndReason.PromptInputExit);
        debugLogger.debug('SessionEnd event completed successfully!!!');
      } catch (err) {
        debugLogger.error(`SessionEnd hook failed: ${err}`);
      }
    });

    registerCleanup(async () => {
      const sandboxed = Boolean(config.getShellExecutionSandbox?.());
      if (sandboxed && !config.getIdeMode()) return;
      const ideClient = await IdeClient.getInstance({ sandboxed });
      await ideClient.disconnect();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);

  /**
   * PR-A wiring: progressive MCP availability.
   *
   * This effect does two coupled things, both gated on `configInitialized`:
   *
   * 1. **16ms batch-flush of `setTools()`**: as each MCP server completes
   *    discover, `McpClientManager` emits `mcp-client-update`. We coalesce
   *    these into at most one `LlmClient.setTools()` call per ~16ms
   *    window. With three MCP servers settling within a few ms of each
   *    other, the model sees one consolidated tool refresh instead of
   *    three back-to-back; with a server stream over 1s, the model sees
   *    each batch with at most one frame of lag (this is the gap the
   *    baseline measured at 6235 ms in three-mixed-mcp before PR-A).
   *
   * 2. **Deferred startup-profile finalize**: in PR-A's default mode
   *    MCP discovery runs in the background, so MCP-related profiler
   *    events arrive AFTER `input_enabled`. The profile file is held open
   *    until either the manager's discovery state reaches `COMPLETED`
   *    (all servers ready or failed) or `STARTUP_PROFILE_FINALIZE_CAP_MS`
   *    elapses (so a hung server doesn't keep the profile open forever).
   *
   * In legacy blocking mode (`QWEN_CODE_LEGACY_MCP_BLOCKING=1`) MCP
   * discovery already completed inside `config.initialize()`, so this
   * effect observes `MCPDiscoveryState.COMPLETED` immediately and finalizes
   * without waiting.
   */
  useEffect(() => {
    if (!isConfigInitialized) return undefined;
    const llmClient = config.getLlmClient();
    if (!llmClient) return undefined;

    const manager = config.getToolRegistry().getMcpClientManager();
    let flushTimer: NodeJS.Timeout | null = null;
    let finalized = false;

    const finalizeOnce = () => {
      if (finalized) return;
      finalized = true;
      finalizeStartupProfile(config.getSessionId());
    };

    // Runs the pending batched setTools() immediately and clears the timer.
    // Returns a promise that resolves when setTools() finishes so callers
    // can sequence subsequent work after `gemini_tools_updated` is
    // recorded into the startup profile.
    const flushNow = (): Promise<void> => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      // LlmClient.setTools() has no try/catch around warmAll() /
      // getFunctionDeclarations() / getChat().setTools(). A silent
      // discard here would make production tool-registration regressions
      // invisible, so route the error through debugLogger.
      return llmClient.setTools().catch((err) => {
        debugLogger.error(
          `setTools() batch-flush failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    };

    const scheduleFlush = () => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushNow();
      }, MCP_BATCH_FLUSH_MS);
    };

    // Match the non-interactive entry points (`llm.tsx`, `session.ts`,
    // `acpAgent.ts`) which warn to stderr when MCP discovery completes with
    // failed servers. The interactive path can't use stderr (it would
    // collide with Ink's rendered output), so we route through
    // `debugLogger.warn` so it shows up under `QWEN_CODE_DEBUG=1` and in
    // the debug log file — matching the channel `setTools()` errors above
    // use. The MCP status footer pill already surfaces failures
    // continuously in the UI; this log is the actionable-on-debug record
    // wenshao asked for in round 7.
    let failureSurfaced = false;
    const surfaceFailuresOnce = () => {
      if (failureSurfaced) return;
      failureSurfaced = true;
      const failedNames =
        typeof config.getFailedMcpServerNames === 'function'
          ? config.getFailedMcpServerNames()
          : [];
      if (failedNames.length > 0) {
        debugLogger.warn(
          `MCP server(s) failed to start: ${failedNames.join(', ')}. ` +
            `Continuing with built-in tools and any servers that did connect.`,
        );
      }
    };

    const onMcpUpdate = () => {
      if (manager.getDiscoveryState() === MCPDiscoveryState.COMPLETED) {
        // Discovery has settled. Flush the pending setTools() NOW (rather
        // than waiting for the 16ms batch timer) and only finalize after
        // it runs — `setTools()` emits the `gemini_tools_updated` event,
        // and finalizing before it fires would drop that event because
        // the module-level `finalized` guard suppresses every subsequent
        // record. That dropped event is what `gemini_tools_lag` is
        // derived from in the profile summary.
        surfaceFailuresOnce();
        void flushNow().finally(finalizeOnce);
      } else {
        scheduleFlush();
      }
    };

    // Legacy / no-MCP path: discovery already finished synchronously
    // inside config.initialize(), so finalize immediately and only keep
    // the flush listener around for late refreshes (e.g. SkillTool's
    // post-construction refreshSkills triggering setTools).
    if (manager.getDiscoveryState() === MCPDiscoveryState.COMPLETED) {
      surfaceFailuresOnce();
      finalizeOnce();
    }

    appEvents.on('mcp-client-update', onMcpUpdate);
    const finalizeCap = setTimeout(
      finalizeOnce,
      STARTUP_PROFILE_FINALIZE_CAP_MS,
    );

    return () => {
      appEvents.off('mcp-client-update', onMcpUpdate);
      if (flushTimer !== null) clearTimeout(flushTimer);
      clearTimeout(finalizeCap);
    };
  }, [isConfigInitialized, config]);

  // Track idle state via ref so the update handler can defer notifications
  // while the model is streaming, without triggering re-renders.
  // Note: isIdleRef.current is assigned after streamingState becomes available
  // (see the assignment below useLlmStream).
  const isIdleRef = useRef(true);
  // Live content-area height, kept in a ref so useLlmStream (called above the
  // point where availableTerminalHeight is computed) can read the current value
  // when bounding the pending item's rendered height. terminalWidthRef pairs
  // with it so the commit loop reads width and height consistently (both live).
  const availableTerminalHeightRef = useRef(0);
  const terminalWidthRef = useRef(0);
  const updateHandlerRef = useRef<{
    cleanup: () => void;
    flush: () => void;
  } | null>(null);

  useEffect(() => {
    const handler = setUpdateHandler(
      historyManager.addItem,
      setUpdateInfo,
      isIdleRef,
    );
    updateHandlerRef.current = handler;
    return () => handler?.cleanup();
  }, [historyManager.addItem]);

  // Derive widths for InputPrompt using shared helper
  const [inputPrefixWidth, setInputPrefixWidth] = useState(2);
  const { inputWidth, suggestionsWidth } = useMemo(() => {
    const { inputWidth, suggestionsWidth } = calculatePromptWidths(
      terminalWidth,
      inputPrefixWidth,
    );
    return { inputWidth, suggestionsWidth };
  }, [terminalWidth, inputPrefixWidth]);
  // Uniform width for bordered box components: accounts for margins and caps at 100
  const mainAreaWidth = Math.min(terminalWidth - 4, 100);
  const staticAreaMaxItemHeight = Math.max(terminalHeight * 4, 100);

  const isValidPath = useCallback((filePath: string): boolean => {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch (_e) {
      return false;
    }
  }, []);

  const preferredEditor = usePreferredEditor();
  const restoredSubmissionRef = useRef<
    | (Pick<
        QueuedUserSubmission,
        | 'modelText'
        | 'submittedPrompt'
        | 'displayText'
        | 'humanInput'
        | 'hasUnknownInput'
        | 'pasteExpansions'
      > & {
        /** Model-bound prompt, when it differs from what the buffer holds. */
        modelSubmission?: string;
      })
    | null
  >(null);
  const [pendingPastes, setPendingPastes] = useState<Map<string, string>>(
    new Map(),
  );
  const submittedPromptProvenanceUnavailableRef = useRef(false);
  const humanInputProvenanceUnavailableRef = useRef(false);
  const setBufferTextRef = useRef<
    ReturnType<typeof useTextBuffer>['setText'] | null
  >(null);
  const invalidateSubmittedPromptProvenance = useCallback(() => {
    restoredSubmissionRef.current = null;
    submittedPromptProvenanceUnavailableRef.current = true;
    humanInputProvenanceUnavailableRef.current = true;
  }, []);
  const handleBufferChange = useCallback((text: string) => {
    if (text.length === 0) {
      if (
        restoredSubmissionRef.current !== null ||
        submittedPromptProvenanceUnavailableRef.current
      ) {
        setBufferTextRef.current?.('', { clearUndoHistory: true });
      }
      restoredSubmissionRef.current = null;
      submittedPromptProvenanceUnavailableRef.current = false;
      humanInputProvenanceUnavailableRef.current = false;
      return;
    }
    if (
      restoredSubmissionRef.current !== null &&
      restoredSubmissionRef.current.modelText !== text
    ) {
      humanInputProvenanceUnavailableRef.current =
        restoredSubmissionRef.current.hasUnknownInput === true ||
        restoredSubmissionRef.current.humanInput === undefined;
      restoredSubmissionRef.current = null;
      submittedPromptProvenanceUnavailableRef.current = true;
    }
  }, []);

  const buffer = useTextBuffer({
    initialText: '',
    viewport: { height: 10, width: inputWidth },
    stdin,
    setRawMode,
    isValidPath,
    shellModeActive,
    preferredEditor,
    onChange: handleBufferChange,
  });
  const setBufferText = buffer.setText;
  setBufferTextRef.current = setBufferText;
  const bufferRef = useRef(buffer);
  bufferRef.current = buffer;
  const pendingPastesRef = useRef(pendingPastes);
  pendingPastesRef.current = pendingPastes;
  // A typed prompt the Mods did not let in comes back to the composer with
  // its pastes collapsed, ahead of anything typed since, as typed text whose
  // provenance is gone.
  const returnPrompt = useCallback(
    (text: string, pastes: ReadonlyMap<string, string> = new Map()) => {
      const draft = restorePasteDraft(text, pastes, pendingPastesRef.current);
      const current = bufferRef.current.text;
      invalidateSubmittedPromptProvenance();
      setPendingPastes(draft.pasteExpansions);
      bufferRef.current.setText(
        current ? `${draft.text}\n${current}` : draft.text,
      );
    },
    [invalidateSubmittedPromptProvenance],
  );
  const restoredPromptStashTargetsRef = useRef(new Set<string>());
  const promptStashTargetDir = config.getTargetDir();
  useEffect(() => {
    if (restoredPromptStashTargetsRef.current.has(promptStashTargetDir)) {
      return;
    }
    restoredPromptStashTargetsRef.current.add(promptStashTargetDir);
    restorePromptStash(promptStashTargetDir, buffer.text, (text) => {
      restoredSubmissionRef.current = null;
      submittedPromptProvenanceUnavailableRef.current = true;
      humanInputProvenanceUnavailableRef.current = true;
      buffer.setText(text);
    });
  }, [buffer, promptStashTargetDir]);

  useEffect(() => {
    let cancelled = false;
    const fetchPastUserMessages = async () => {
      const pastMessagesRaw = (await logger?.getPreviousUserMessages()) || [];
      if (!cancelled) {
        setPastUserMessages(pastMessagesRaw);
      }
    };
    void fetchPastUserMessages();
    return () => {
      cancelled = true;
    };
  }, [logger, pastUserMessagesVersion]);

  const fallbackSessionUserMessages = useMemo(
    () =>
      historyManager.sessionUserMessages === undefined
        ? realUserPromptTexts(historyManager.history)
        : undefined,
    [historyManager.sessionUserMessages, historyManager.history],
  );
  const sessionUserMessages =
    historyManager.sessionUserMessages ?? fallbackSessionUserMessages!;

  const userMessages = useMemo(() => {
    // Current-session messages are oldest-first; reversing yields newest-first.
    // Combining with past messages and running dedupeNewestFirst keeps the
    // first (newest) occurrence so resubmitting an old prompt promotes it to
    // "most recent" rather than leaving a stale copy at an older position.
    const combinedMessages = [
      ...[...sessionUserMessages].reverse(),
      ...pastUserMessages,
    ];
    return dedupeNewestFirst(combinedMessages).reverse();
  }, [sessionUserMessages, pastUserMessages]);

  const remountStaticHistory = useCallback(() => {
    setHistoryRemountKey((prev) => prev + 1);
  }, []);

  // In VP mode (ui.useTerminalBuffer) the React tree fully owns the visible
  // region via ink 7 native overflow clipping. The remount-key bump is
  // write-free but not inert: one-shot <Static> output keyed by it (agent
  // tab history in AgentChatContent) is only re-emitted on a bump.
  // refreshStatic must stay write-free in VP: ordinary callers (Ctrl+O,
  // model change, /clear, ...) get their visible refresh from the state
  // change that triggered them, and replaying the pre-change frame would
  // flash stale content. Only the wake/SIGCONT path (wakeRepaint below) does
  // a physical clear-and-replay, because there the terminal buffer may be
  // stale or rearranged while Ink both erases with a stale relative count
  // and skips redraws whose output is unchanged.
  const [useTerminalBuffer] = useState(
    () =>
      initialUseVirtualViewport ??
      shouldUseVirtualViewport(
        settings.merged.ui?.useTerminalBuffer,
        config.getScreenReader(),
        isInteractiveTerminal(),
      ),
  );

  useEffect(() => {
    getInteractiveModSession(config)?.setPresentation({
      isFullscreen: useTerminalBuffer,
      columns: terminalWidth,
    });
  }, [config, useTerminalBuffer, terminalWidth]);

  // The VP post-shrink clear window (terminal-resize-reflow) wipes one-shot
  // <Static> content from the viewport just like the wake path; pair it with
  // the same remount bump so keyed statics (agent tab history) re-emit. The
  // window's CLEAR_VIEWPORT substitutes wipe the just-re-emitted statics on
  // every in-window redraw, so bump again once the window closes.
  const prevTerminalWidthRef = useRef(terminalWidth);
  const shrinkRemountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  useEffect(() => {
    const prev = prevTerminalWidthRef.current;
    prevTerminalWidthRef.current = terminalWidth;
    if (useTerminalBuffer && terminalWidth < prev) {
      remountStaticHistory();
      if (shrinkRemountTimerRef.current) {
        clearTimeout(shrinkRemountTimerRef.current);
      }
      // Slightly past CLEAR_WINDOW_MS (600) so the last window clear lands
      // before the re-emit.
      shrinkRemountTimerRef.current = setTimeout(remountStaticHistory, 650);
    }
  }, [terminalWidth, useTerminalBuffer, remountStaticHistory]);
  useEffect(
    () => () => {
      if (shrinkRemountTimerRef.current) {
        clearTimeout(shrinkRemountTimerRef.current);
      }
    },
    [],
  );

  const showScrollbar = settings.merged.ui?.showScrollbar ?? true;
  const refreshStatic = useCallback(() => {
    if (!useTerminalBuffer) {
      stdout.write(ansiEscapes.clearTerminal);
    }
    // VP stays write-free for ordinary callers (/clear, model change, Ctrl+O,
    // ...): replaying the pre-change frame would flash stale content. Their
    // visible refresh comes from the state change that triggered them. The
    // wake/SIGCONT path repaints separately via useWakeRepaint below.
    remountStaticHistory();
  }, [useTerminalBuffer, remountStaticHistory, stdout]);

  // Wake/SIGCONT: the terminal buffer may be stale or rearranged, and Ink
  // both erases with a stale relative count and skips redraws whose output
  // is unchanged — so VP repaints by replaying the last frame over a clean
  // viewport (viewport-only: clearTerminal's 3J would destroy scrollback /
  // Warp history) and bumps the static remount key so one-shot <Static>
  // history (agent tabs) is re-emitted over the clear. Static mode uses the
  // ordinary refreshStatic. Selection extracted (buildWakeRepaint) for unit
  // coverage.
  const wakeRepaint = useMemo(
    () =>
      buildWakeRepaint({
        isVP: useTerminalBuffer,
        repaintViewport,
        refreshStatic,
        remountStaticHistory,
      }),
    [useTerminalBuffer, repaintViewport, refreshStatic, remountStaticHistory],
  );

  // Keep the static header in sync with model changes without polling.
  // Ink's <Static> output is append-only, so model changes must explicitly
  // clear and remount the static region to redraw the banner at the top.
  //
  // Two requirements pull in opposite directions:
  //   (a) refreshStatic() must NOT be called from inside a setState updater,
  //       because React.StrictMode double-invokes updaters in dev and we'd
  //       fire two clearTerminal writes per model swap.
  //   (b) setHistoryRemountKey (inside refreshStatic) and setCurrentModel
  //       MUST land in the SAME commit. MainContent's <Static> key is
  //       `${historyRemountKey}-${currentModel}` and its render-phase
  //       progressive-replay reset (lastRemountKey !== historyRemountKey)
  //       only fires when historyRemountKey changes. If currentModel
  //       changes first in its own render, Static remounts with the OLD
  //       remount key and the unreset (full-length) replayCount — i.e.
  //       a full-history Static render that bypasses progressive replay
  //       (the issue #3899 freeze regression). See PR #4119 review.
  //
  // Fix: side-effect lives in the event handler (NOT the updater); a ref
  // guard de-dupes same-model notifications. React batches the
  // setHistoryRemountKey (via refreshStatic) and setCurrentModel calls in
  // this event handler into a single commit, so the render-phase reset
  // and the Static remount happen together — no full-history flash.
  const lastNotifiedModelRef = useRef(currentModel);
  useEffect(() => {
    const unsubscribe = config.onModelChange((model) => {
      if (lastNotifiedModelRef.current === model) {
        return;
      }
      lastNotifiedModelRef.current = model;
      refreshStatic();
      setCurrentModel(model);
    });
    return unsubscribe;
  }, [config, refreshStatic]);

  const {
    isThemeDialogOpen,
    openThemeDialog,
    handleThemeSelect,
    handleThemeHighlight,
  } = useThemeCommand(
    settings,
    setThemeError,
    historyManager.addItem,
    initializationResult.themeError,
    config,
  );

  const {
    isApprovalModeDialogOpen,
    openApprovalModeDialog,
    handleApprovalModeSelect,
  } = useApprovalModeCommand(settings, config, historyManager.addItem);

  const { isEffortDialogOpen, openEffortDialog, handleEffortSelect } =
    useEffortCommand(settings, config, historyManager.addItem);

  const {
    isOutputStyleDialogOpen,
    outputStyleChoices,
    openOutputStyleDialog,
    handleOutputStyleSelect,
  } = useOutputStyleCommand(settings, config, historyManager.addItem);

  const handleAuthChange = useCallback(() => {
    const model = config.getModel();
    lastNotifiedModelRef.current = model;
    refreshStatic();
    setCurrentModel(model);
  }, [config, refreshStatic]);

  const auth = useAuthCommand(
    settings,
    config,
    historyManager.addItem,
    handleAuthChange,
    initializationResult.skipStartupAuthDialog,
  );
  const { state: authState, actions: authActions } = auth;
  const { onAuthError, openAuthDialog, closeAuthDialog } = authActions;
  const { isAuthDialogOpen, isAuthenticating, pendingAuthType } = authState;

  useInitializationAuthError(
    initializationResult.skipStartupAuthDialog
      ? null
      : initializationResult.authError,
    onAuthError,
  );

  // Sync user tier from config when authentication changes
  // TODO: Implement getUserTier() method on Config if needed
  // useEffect(() => {
  //   if (authState === AuthState.Authenticated) {
  //     setUserTier(config.getUserTier());
  //   }
  // }, [config, authState]);

  // Check for enforced auth type mismatch
  useEffect(() => {
    // Check for initialization error first
    const currentAuthType = config.getModelsConfig().getCurrentAuthType();

    if (
      settings.merged.security?.auth?.enforcedType &&
      currentAuthType &&
      settings.merged.security?.auth.enforcedType !== currentAuthType
    ) {
      onAuthError(
        t(
          'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.',
          {
            enforcedType: String(settings.merged.security?.auth.enforcedType),
            currentType: String(currentAuthType),
          },
        ),
      );
    }
  }, [settings.merged.security?.auth?.enforcedType, config, onAuthError]);

  const [editorError, setEditorError] = useState<string | null>(null);
  const {
    isEditorDialogOpen,
    openEditorDialog,
    handleEditorSelect,
    exitEditorDialog,
  } = useEditorSettings(
    settings,
    setEditorError,
    historyManager.addItem,
    config,
  );

  const { isSettingsDialogOpen, openSettingsDialog, closeSettingsDialog } =
    useSettingsCommand();
  const [isStatusLineDialogOpen, setStatusLineDialogOpen] = useState(false);
  const [statusLinePreviewConfig, setStatusLinePreviewConfig] =
    useState<StatusLinePresetConfig>();
  const openStatusLineDialog = useCallback(
    () => setStatusLineDialogOpen(true),
    [],
  );
  const closeStatusLineDialog = useCallback(() => {
    setStatusLinePreviewConfig(undefined);
    setStatusLineDialogOpen(false);
  }, []);
  const [statusLineSettingsVersion, setStatusLineSettingsVersion] = useState(0);
  const [statusLineConfigOverride, setStatusLineConfigOverride] = useState<
    StatusLinePresetConfig | undefined
  >(undefined);
  const notifyStatusLineSettingsChanged = useCallback(
    (newConfig: StatusLinePresetConfig) => {
      setStatusLineConfigOverride(newConfig);
      setStatusLineSettingsVersion((version) => version + 1);
    },
    [],
  );
  const { isMemoryDialogOpen, openMemoryDialog, closeMemoryDialog } =
    useMemoryDialog();

  const {
    isModelDialogOpen,
    isFastModelMode,
    isAdvisorModelMode,
    isVoiceModelMode,
    isVisionModelMode,
    isCompactionModelMode,
    isImageModelMode,
    modelDialogPersistScope,
    openModelDialog,
    closeModelDialog,
  } = useModelCommand();
  const { activeArenaDialog, openArenaDialog, closeArenaDialog } =
    useArenaCommand();

  // Session name state (set via /rename, restored on /resume)
  const [sessionName, setSessionName] = useState<string | null>(null);

  useEffect(() => {
    const chatRecordingService = config.getChatRecordingService();
    if (!chatRecordingService?.setTitleRecordedCallback) return;

    // Chain with existing callback (e.g., Session's ACP notification)
    const existingCallback = chatRecordingService.getTitleRecordedCallback();
    chatRecordingService.setTitleRecordedCallback(
      (customTitle, source, sessionId, explicitRename) => {
        if (explicitRename === undefined) {
          existingCallback?.(customTitle, source, sessionId);
        } else {
          existingCallback?.(customTitle, source, sessionId, explicitRename);
        }
        if (sessionId === config.getSessionId()) {
          setSessionName(customTitle);
        }
      },
    );

    return () => {
      // Restore original callback on unmount
      chatRecordingService.setTitleRecordedCallback(existingCallback);
    };
  }, [config]);

  useEffect(() => {
    if (typeof config.onChatRecordingFailure !== 'function') return;
    return config.onChatRecordingFailure(() => {
      addHistoryItem(
        {
          type: MessageType.WARNING,
          text: t(TUI_CHAT_RECORDING_FAILURE_MESSAGE),
        },
        Date.now(),
      );
    });
  }, [addHistoryItem, config]);

  useEffect(() => {
    // Surface the fail-closed project-hook gate instead of letting hooks
    // stop silently after the explicit-trust requirement.
    if (
      !config.isInteractive() ||
      config.isExplicitlyTrustedFolder() ||
      config.getBareMode() ||
      config.isSafeMode() ||
      // With every hook disabled the trust gate is not why they are absent.
      config.getDisableAllHooks() ||
      // Warn only when the hooks really are withheld: the execution accessor
      // serves an approved block despite the trust gate. `pending === false`
      // alone is not "approved" — it also means "nothing to approve" (an
      // untrusted folder with the trust feature on), the case this warning
      // exists for.
      config.getProjectHooks() !== undefined
    ) {
      return;
    }
    const projectHooks = settings.workspace?.settings?.hooks;
    if (
      !projectHooks ||
      typeof projectHooks !== 'object' ||
      Object.keys(projectHooks).length === 0
    ) {
      return;
    }
    addHistoryItem(
      {
        type: MessageType.WARNING,
        text:
          config.isProjectHooksApprovalGated() &&
          config.isProjectHooksPendingApproval()
            ? t(
                'Project hooks in .qwen/settings.json were not loaded. Approve them in the dialog, or enable security.folderTrust.enabled and trust the folder.',
              )
            : t(
                'Project hooks in .qwen/settings.json were not loaded: this folder is not explicitly trusted. Enable security.folderTrust.enabled and trust the folder to run them.',
              ),
      },
      Date.now(),
    );
    // Startup notice only; later trust changes take effect on restart/reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config]);

  const clearPendingStateRef = useRef<() => void>(() => {});
  const clearPendingStateFromRef = useCallback(
    () => clearPendingStateRef.current(),
    [],
  );

  const {
    isResumeDialogOpen,
    resumeMatchedSessions,
    openResumeDialog,
    closeResumeDialog,
    handleResume,
  } = useResumeCommand({
    config,
    settings,
    historyManager,
    // Route the interactive /resume through the latch-reconciling wrapper
    // so same-id resume (no sessionId change → no effect re-arm) still
    // re-arms the latch when the rebuilt history has no announcement.
    loadHistory: loadHistoryWithLatchReconciliation,
    startNewSession,
    seedPromptCount,
    clearPendingState: clearPendingStateFromRef,
    setSessionName,
    remount: refreshStatic,
  });

  const { handleBranch } = useBranchCommand({
    config,
    settings,
    historyManager,
    startNewSession,
    seedPromptCount,
    clearPendingState: clearPendingStateFromRef,
    setSessionName,
    remount: refreshStatic,
  });

  const {
    isDeleteDialogOpen,
    openDeleteDialog,
    closeDeleteDialog,
    handleDelete,
    handleDeleteMany,
  } = useDeleteCommand({
    config,
    addItem: historyManager.addItem,
    logger,
    onSessionsDeleted: refreshPastUserMessages,
  });

  const [isHelpDialogOpen, setHelpDialogOpen] = useState(false);
  const [activeHelpTab, setHelpTab] = useState<
    'general' | 'commands' | 'custom-commands'
  >('general');
  const openHelpDialog = useCallback(() => setHelpDialogOpen(true), []);
  const closeHelpDialog = useCallback(() => setHelpDialogOpen(false), []);

  const { vimEnabled } = useVimModeState();
  const { toggleVimEnabled } = useVimModeActions();

  useLayoutEffect(() => {
    if (vimEnabled && buffer.text.length > 0) {
      // Vim edits cannot preserve Hook provenance. Register pastes separately
      // invalidate human origin at the mutation site.
      submittedPromptProvenanceUnavailableRef.current = true;
    }
  }, [buffer.text, vimEnabled]);

  const {
    isSubagentCreateDialogOpen,
    openSubagentCreateDialog,
    closeSubagentCreateDialog,
  } = useSubagentCreateDialog();
  const {
    isAgentsManagerDialogOpen,
    openAgentsManagerDialog,
    closeAgentsManagerDialog,
  } = useAgentsManagerDialog();
  const {
    isSkillsManagerDialogOpen,
    openSkillsManagerDialog,
    closeSkillsManagerDialog,
  } = useSkillsManagerDialog();
  const {
    isExtensionsManagerDialogOpen,
    openExtensionsManagerDialog,
    closeExtensionsManagerDialog,
  } = useExtensionsManagerDialog();
  const { isMcpDialogOpen, openMcpDialog, closeMcpDialog } = useMcpDialog();
  const { isHooksDialogOpen, openHooksDialog, closeHooksDialog } =
    useHooksDialog();
  const { isStatsDialogOpen, openStatsDialog, closeStatsDialog } =
    useStatsDialog();

  // Ref bridges: these callbacks are defined later, but slashCommandActions
  // needs them now. The refs let the useMemo capture stable function pointers
  // whose implementations are swapped in once the real callbacks exist.
  const openRewindSelectorRef = useRef<(origin?: 'slash-command') => void>(
    () => {},
  );
  const cancelOngoingRequestRef = useRef<() => void>(() => {});

  // /diff opens a per-turn diff dialog. Unlike rewind, no double-press or
  // history-bound guard is needed, so the open/close handlers can live here
  // (no ref bridge required).
  const [isDiffDialogOpen, setIsDiffDialogOpen] = useState(false);
  const openDiffDialog = useCallback(() => {
    setIsDiffDialogOpen(true);
  }, []);
  const closeDiffDialog = useCallback(() => {
    setIsDiffDialogOpen(false);
  }, []);

  // Skill-review dialog: confirms auto-generated skills before they enter the
  // skill library. This state is populated by the skill-review subscription
  // effect below; the dialog component itself lives in SkillReviewDialog.tsx.
  const [isSkillReviewDialogOpen, setIsSkillReviewDialogOpen] = useState(false);
  const [skillReviewPending, setSkillReviewPending] =
    useState<UIState['skillReviewPending']>(null);
  // Batches the user dismissed via Esc ("decide later"), so the idle effect
  // doesn't immediately reopen them. A Set (not a single value) so dismissing
  // batch B can't accidentally re-arm a still-dismissed batch A.
  const skillReviewDismissedTaskIdsRef = useRef<Set<string>>(new Set());
  // Esc: defer the current batch — record it and close.
  const dismissSkillReviewDialog = useCallback(() => {
    if (skillReviewPending) {
      skillReviewDismissedTaskIdsRef.current.add(skillReviewPending.taskId);
    }
    setIsSkillReviewDialogOpen(false);
  }, [skillReviewPending]);
  // Worked through the batch (keep/discard/all): close WITHOUT marking it
  // dismissed, so if some accepts failed the unresolved skills can reopen.
  const closeSkillReviewDialog = useCallback(
    () => setIsSkillReviewDialogOpen(false),
    [],
  );
  const acceptPendingSkill = useCallback(
    (skillName: string) => {
      if (!skillReviewPending) return;
      void config
        .getMemoryManager()
        .acceptPendingSkillFromTask(skillReviewPending.taskId, skillName)
        .catch(() => {
          // Failure is logged in the manager; swallow here so an unhandled
          // rejection doesn't surface in the UI. The skill stays pending.
        });
    },
    [config, skillReviewPending],
  );
  const rejectPendingSkill = useCallback(
    (skillName: string) => {
      if (!skillReviewPending) return;
      void config
        .getMemoryManager()
        .rejectPendingSkillFromTask(skillReviewPending.taskId, skillName)
        .catch(() => {
          // Failure is logged in the manager; swallow here so an unhandled
          // rejection doesn't surface in the UI. The skill stays pending.
        });
    },
    [config, skillReviewPending],
  );

  // Subscribe to skill-review task changes and keep skillReviewPending in sync.
  useEffect(() => {
    const mgr = config.getMemoryManager();
    const projectRoot = config.getProjectRoot();
    // Skip the state update (and the re-render of every UIState consumer) when
    // the pending set hasn't actually changed — skill-review notifications fire
    // for unrelated transitions too.
    let lastSig = '';
    const refresh = () => {
      const tasks = mgr.listTasksByType('skill-review', projectRoot);
      const withPending = tasks.find((tk) => {
        const p = tk.metadata?.['pendingSkills'];
        return Array.isArray(p) && p.length > 0;
      });
      if (!withPending) {
        if (lastSig !== '') {
          lastSig = '';
          setSkillReviewPending(null);
        }
        return;
      }
      const pendingSkills = withPending.metadata!['pendingSkills'] as Array<{
        name: string;
        description: string;
        stagedManifestPath: string;
      }>;
      const sig = `${withPending.id}|${pendingSkills
        .map((p) => p.name)
        .join(' ')}`;
      if (sig === lastSig) return;
      lastSig = sig;
      setSkillReviewPending({
        taskId: withPending.id,
        skills: pendingSkills.map((p) => ({
          name: p.name,
          description: p.description,
          stagedManifestPath: p.stagedManifestPath,
        })),
      });
    };
    const unsub = mgr.subscribe(refresh, { taskType: 'skill-review' });
    refresh();
    return unsub;
  }, [config]);

  const slashCommandActions = useMemo(
    () => ({
      openAuthDialog,
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      openSettingsDialog,
      openStatusLineDialog,
      openModelDialog,
      openTrustDialog,
      openArenaDialog,
      openPermissionsDialog,
      openApprovalModeDialog,
      openEffortDialog,
      openOutputStyleDialog,
      quit: (messages: HistoryItem[]) => {
        prepareFileWatchersForProcessExit();
        try {
          cancelOngoingRequestRef.current();
        } catch (error) {
          debugLogger.debug('Failed to cancel request while quitting:', error);
        }
        setQuittingMessages(messages);
        // Signal the client to skip background memory tasks (extract, dream,
        // skill review) so the process can exit without spawning new agent
        // work during the exit window.
        config.getLlmClient()?.requestShutdown();
        setTimeout(async () => {
          await runExitCleanup();
          await exitCleanly(0);
        }, 100);
      },
      setDebugMessage,
      dispatchExtensionStateUpdate,
      addConfirmUpdateExtensionRequest,
      openSubagentCreateDialog,
      openAgentsManagerDialog,
      openSkillsManagerDialog,
      openExtensionsManagerDialog,
      openMcpDialog,
      openHooksDialog,
      openStatsDialog,
      openResumeDialog,
      openRewindSelector: (origin?: 'slash-command') =>
        openRewindSelectorRef.current(origin),
      openDiffDialog,
      handleResume,
      handleBranch,
      openDeleteDialog,
      openHelpDialog,
      clearPendingState: () => clearPendingStateRef.current(),
    }),
    [
      openAuthDialog,
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      openSettingsDialog,
      openStatusLineDialog,
      openModelDialog,
      openArenaDialog,
      setDebugMessage,
      dispatchExtensionStateUpdate,
      openTrustDialog,
      openPermissionsDialog,
      openApprovalModeDialog,
      openEffortDialog,
      openOutputStyleDialog,
      addConfirmUpdateExtensionRequest,
      openSubagentCreateDialog,
      openAgentsManagerDialog,
      openSkillsManagerDialog,
      openExtensionsManagerDialog,
      openMcpDialog,
      openHooksDialog,
      openStatsDialog,
      openResumeDialog,
      handleResume,
      handleBranch,
      openDeleteDialog,
      openHelpDialog,
      openDiffDialog,
      config,
    ],
  );

  useEffect(() => {
    if (
      process.env['QWEN_ACP_TERMINAL_AUTH'] === '1' &&
      auth.authState === AuthState.Authenticated
    ) {
      slashCommandActions.quit([]);
    }
  }, [auth.authState, slashCommandActions]);

  const {
    handleSlashCommand,
    slashCommands,
    recentSlashCommands,
    pendingHistoryItems: pendingSlashCommandHistoryItems,
    btwItem,
    setBtwItem,
    cancelBtw,
    cancelSlashCommand,
    isCommandCancellationBlocked,
    isCommandCommitting,
    commandCancellationBlocked,
    commandContext,
    shellConfirmationRequest,
    confirmationRequest,
    reloadCommands,
  } = useSlashCommandProcessor(
    config,
    settings,
    historyManager.history,
    historyManager.addItem,
    historyManager.clearItems,
    loadHistoryWithLatchReconciliation,
    refreshStatic,
    toggleVimEnabled,
    setIsProcessing,
    isIdleRef,
    setMemoryFileCount,
    slashCommandActions,
    extensionsUpdateStateInternal,
    isConfigInitialized,
    logger,
    historyManager.updateItem,
    setSessionName,
    extensionRefreshState,
  );

  // onDebugMessage should log to debug logfile, not update footer debugMessage
  const onDebugMessage = useCallback(
    (message: string) => {
      config.getDebugLogger().debug(message);
    },
    [config],
  );

  const handleWorktreeExit = useCallback(
    async (choice: 'keep' | 'remove' | 'cancel') => {
      if (choice === 'cancel') {
        setShowWorktreeExitDialog(false);
        return;
      }
      setShowWorktreeExitDialog(false);
      if (choice === 'remove' && config.getShellExecutionSandbox?.()) {
        historyManager.addItem(
          {
            type: MessageType.ERROR,
            text: 'Worktree removal is unavailable in tool sandbox.',
          },
          Date.now(),
        );
        return;
      }
      if (choice === 'remove' && activeWorktree) {
        try {
          // Anchor at the repo top-level (captured at enter time) rather
          // than the current targetDir — when the CLI was launched from
          // a monorepo subdirectory, `config.getTargetDir()` is that
          // subdir but the worktree lives at `<repoRoot>/.qwen/worktrees/`,
          // so a service rooted at the subdir would never find it. (PR
          // #4174 review finding 3252368637.)
          const svc = new GitWorktreeService(activeWorktree.originalCwd, {
            worktreeRoot: config.getWorktreeRoot?.(),
          });
          // Ownership guard — read the in-worktree session marker and
          // refuse to remove a worktree owned by a different session
          // (stale sidecar, copied state from another machine, etc.).
          // Mirrors the guard ExitWorktreeTool applies on the model
          // path; without it the dialog could destroy a worktree it
          // doesn't own. (PR #4174 review #3259975247.)
          const owner = await readWorktreeSessionMarker(activeWorktree.path);
          const currentSessionId = config.getSessionId();
          if (owner !== null && owner !== currentSessionId) {
            const ownerActive = await isSessionRuntimeActive(owner, [
              activeWorktree.originalCwd,
              activeWorktree.path,
            ]).catch((error) => {
              config
                .getDebugLogger()
                .warn(
                  `Worktree owner runtime check failed for ${owner}: ${error}`,
                );
              return true;
            });
            if (ownerActive) {
              historyManager.addItem(
                {
                  type: MessageType.ERROR,
                  text:
                    `Refusing to remove worktree "${activeWorktree.slug}" — ` +
                    `it was created by a different session (owner=${owner}). ` +
                    `Resume the owning session to drop it, or remove it ` +
                    `manually with \`git worktree remove ${activeWorktree.path}\`.`,
                },
                Date.now(),
              );
              return;
            }
          }
          // The user just clicked Remove on a dialog that already showed
          // the dirty-state and unmerged-commit counts ("discards N
          // commits, M files"). Force-delete the branch to honour that
          // intent — without it, `git branch -d` refuses unmerged
          // commits and the branch is silently preserved, contradicting
          // the dialog text. (Finding 3252368640 part 2.)
          const result = await svc.removeUserWorktree(activeWorktree.slug, {
            deleteBranch: true,
            forceDeleteBranch: true,
            branchOwned:
              activeWorktree.branch !== '' &&
              activeWorktree.branch ===
                worktreeBranchForSlug(activeWorktree.slug),
            baseCommit:
              activeWorktree.worktreeBase ?? activeWorktree.originalHeadCommit,
          });
          // removeUserWorktree returns {success, error} on failure — it
          // does NOT throw — so the previous try/catch never tripped on
          // a soft failure. If removal failed, leave the sidecar intact
          // so the next --resume can still see the worktree. Surface
          // the error in history and stay in the session so the user
          // can decide what to do (retry via exit_worktree, fix the
          // underlying problem, or force-quit). Previously the dialog
          // silently /quit on failure, contradicting the "discards N
          // commits, M files" intent the user clicked Remove on.
          // (Findings 3252368640 part 1 + 3256237933.)
          if (!result.success) {
            historyManager.addItem(
              {
                type: MessageType.ERROR,
                text:
                  `Failed to remove worktree "${activeWorktree.slug}": ` +
                  `${result.error ?? 'unknown error'}. The worktree is ` +
                  `still on disk; use \`exit_worktree\` to retry or ` +
                  `remove it manually with \`git worktree remove\`.`,
              },
              Date.now(),
            );
            return;
          }
          await clearWorktreeSession(
            config
              .getSessionService()
              .getWorktreeSessionPath(config.getSessionId()),
          );
        } catch (error) {
          // Hard failure (e.g. git binary missing, GitWorktreeService
          // constructor threw). Same treatment as the soft failure
          // path: surface to the user and stay alive — silent /quit
          // here would leave the user wondering whether the worktree
          // was actually removed.
          historyManager.addItem(
            {
              type: MessageType.ERROR,
              text:
                `Worktree removal failed for "${activeWorktree.slug}": ` +
                `${error instanceof Error ? error.message : String(error)}. ` +
                `Use \`exit_worktree\` or remove it manually.`,
            },
            Date.now(),
          );
          return;
        }
      }
      handleSlashCommand('/quit');
    },
    [activeWorktree, config, handleSlashCommand, historyManager],
  );

  const performMemoryRefresh = useCallback(async () => {
    // Safe mode: skip all context file loading, matching refreshHierarchicalMemory()
    if (config.isSafeMode()) {
      config.setUserMemory('');
      config.setMemoryFileCount(0);
      config.setContextFilePaths([]);
      config.setConditionalRulesRegistry(
        new ConditionalRulesRegistry([], config.getWorkingDir()),
      );
      setMemoryFileCount(0);
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text: 'Safe mode active — skipping context file refresh.',
        },
        Date.now(),
      );
      return;
    }

    historyManager.addItem(
      {
        type: MessageType.INFO,
        text: 'Refreshing hierarchical memory (QWEN.md or other context files)...',
      },
      Date.now(),
    );
    try {
      const {
        memoryContent,
        fileCount,
        contextFilePaths,
        conditionalRules,
        projectRoot,
      } = await loadHierarchicalMemory(
        config.getWorkingDir(),
        settings.merged.context?.loadFromIncludeDirectories
          ? config.getWorkspaceContext().getDirectories()
          : [],
        config.getFileService(),
        config.getExtensionContextFilePaths(),
        config.isTrustedFolder(),
        settings.merged.context?.importFormat || 'tree', // Use setting or default to 'tree'
        config.getContextRuleExcludes(),
        {
          loadReason: 'refresh',
          extensionRuleSources: config.getExtensionRuleSources(),
          onInstructionsLoaded: createInstructionsLoadedCallback(() =>
            config.getHookSystem(),
          ),
        },
      );

      config.setUserMemory(memoryContent);
      config.setMemoryFileCount(fileCount);
      config.setContextFilePaths(contextFilePaths);
      config.setConditionalRulesRegistry(
        new ConditionalRulesRegistry(conditionalRules, projectRoot),
      );
      setMemoryFileCount(fileCount);

      historyManager.addItem(
        {
          type: MessageType.INFO,
          text: `Memory refreshed successfully. ${
            memoryContent.length > 0
              ? `Loaded ${memoryContent.length} characters from ${fileCount} file(s).`
              : 'No memory content found.'
          }`,
        },
        Date.now(),
      );
      debugLogger.debug(
        `[DEBUG] Refreshed memory content in config: ${memoryContent.substring(
          0,
          200,
        )}...`,
      );
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      historyManager.addItem(
        {
          type: MessageType.ERROR,
          text: `Error refreshing memory: ${errorMessage}`,
        },
        Date.now(),
      );
      debugLogger.error('Error refreshing memory:', error);
    }
  }, [config, historyManager, settings.merged]);

  const cancelHandlerRef = useRef<(info?: CancelSubmitInfo) => void>(() => {});
  const midTurnDrainRef = useRef<UseMessageQueueReturn['drainQueue'] | null>(
    null,
  );
  const midTurnRestoreRef = useRef<
    UseMessageQueueReturn['restoreMessages'] | null
  >(null);
  // Mid-turn cross-session delivery, appended last because useLlmStream takes
  // positional arguments. Null means the hook never attempts a peer drain.
  const midTurnPeerDrainRef = useRef<PeerMidTurnDrain | null>(null);
  const goalQueueRef = useRef<
    | (Pick<
        UseMessageQueueReturn,
        | 'peekNextUserBatchKey'
        | 'claimDirectUserAdmission'
        | 'claimGoalTurn'
        | 'hasQueuedUserMessages'
        | 'getPendingSubmissionCount'
      > & {
        waitForReservationSettlement: () => Promise<void>;
        submissionInFlightRef: RefObject<boolean>;
        onSubmissionSettled: () => void;
      })
    | null
  >(null);
  const goalReservationSettlementRef = useRef<Promise<void>>(Promise.resolve());
  const submissionInFlightRef = useRef(false);
  const [submissionSettledRevision, setSubmissionSettledRevision] = useState(0);
  const onSubmissionSettled = useCallback(() => {
    setSubmissionSettledRevision((revision) => revision + 1);
  }, []);
  const waitForReservationSettlement = useCallback(
    () => goalReservationSettlementRef.current,
    [],
  );

  const {
    streamingState,
    submitQuery,
    initError,
    pendingHistoryItems: pendingLlmHistoryItems,
    clearPendingState,
    thought,
    cancelOngoingRequest,
    preemptGoalTurn,
    retryLastPrompt,
    handleApprovalModeChange,
    activePtyId,
    pendingToolCalls,
    streamingResponseLengthRef,
    isReceivingContent,
    workflowKeywordActive,
    turnCancelledRef,
  } = useLlmStream(
    config.getLlmClient(),
    historyManager.history,
    historyManager.addItem,
    config,
    isConfigInitialized,
    settings,
    onDebugMessage,
    handleSlashCommand,
    shellModeActive,
    () => settings.merged.general?.preferredEditor as EditorType,
    onAuthError,
    performMemoryRefresh,
    modelSwitchedFromQuotaError,
    setModelSwitchedFromQuotaError,
    refreshStatic,
    (info) => cancelHandlerRef.current(info),
    setEmbeddedShellFocused,
    terminalWidth,
    terminalHeight,
    midTurnDrainRef,
    logger,
    availableTerminalHeightRef,
    terminalWidthRef,
    midTurnRestoreRef,
    goalQueueRef,
    returnPrompt,
    isCommandCancellationBlocked,
    midTurnPeerDrainRef,
  );
  cancelOngoingRequestRef.current = cancelOngoingRequest;
  clearPendingStateRef.current = clearPendingState;

  // Now that streamingState is available, keep isIdleRef in sync and
  // flush any deferred update notifications when the model finishes responding.
  isIdleRef.current = streamingState === StreamingState.Idle;

  useEffect(() => {
    if (streamingState === StreamingState.Idle) {
      updateHandlerRef.current?.flush();
    }
  }, [streamingState]);

  // Auto-open the skill-review dialog when idle and there are pending skills.
  // Gated on the live auto-skill flag: after the dialog's turn-off option
  // (which disables the feature and closes WITHOUT dismissing), the batch must
  // not re-pop — but re-enabling auto-skill from /memory flips the flag back,
  // and the batch can then reopen. The flag lives on the stable `config`
  // object (mutated imperatively), so no dependency changes when it flips;
  // `isMemoryDialogOpen` is a dependency precisely so that closing /memory —
  // the only in-session place the flag can be re-enabled — re-runs this check
  // even when the app is already idle. It doubles as a gate so the review
  // dialog never pops over the open /memory dialog.
  useEffect(() => {
    if (
      shouldAutoOpenSkillReview({
        pending: skillReviewPending,
        streamingState,
        isMemoryDialogOpen,
        autoSkillEnabled: config.getAutoSkillEnabled(),
        dismissedTaskIds: skillReviewDismissedTaskIdsRef.current,
      })
    ) {
      setIsSkillReviewDialogOpen(true);
    }
  }, [skillReviewPending, streamingState, isMemoryDialogOpen, config]);

  // Contextual tips — show tips based on context usage after model responses
  // Defer TipHistory loading when tips are disabled to avoid side effects
  // (sessionCount increment + disk write) when the user has opted out.
  const tipsDisabled = !!(
    settings.merged.ui?.hideTips || config.getScreenReader()
  );
  const tipHistory = useMemo(
    () => (tipsDisabled ? null : getTipHistory()),
    [tipsDisabled],
  );
  useContextualTips({
    streamingState,
    lastPromptTokenCount: sessionStats.lastPromptTokenCount,
    sessionPromptCount: sessionStats.userPromptCount,
    config,
    tipHistory,
    addItem: historyManager.addItem,
    hideTips: tipsDisabled,
  });

  // Track whether the input area has any Tab consumer (autocomplete dropdown,
  // followup suggestion, mid-input ghost text, reverse/command search). When
  // true, we suppress the Windows-only "bare Tab cycles approval mode"
  // fallback so a single Tab keystroke triggers only one action. See #4171.
  const [hasTabConsumer, setHasTabConsumer] = useState(false);

  const agentViewState = useAgentViewState();
  const { dialogOpen: bgTasksDialogOpen, entries: bgTaskEntries } =
    useBackgroundTaskViewState();
  const { closeDialog: closeBgTasksDialog } = useBackgroundTaskViewActions();

  // Prompt suggestion state
  const [promptSuggestion, setPromptSuggestion] = useState<string | null>(null);
  const prevStreamingStateRef = useRef<StreamingState>(StreamingState.Idle);
  const speculationRef = useRef<SpeculationState>(IDLE_SPECULATION);
  const suggestionAbortRef = useRef<AbortController | null>(null);

  // Aborts in-flight suggestion generation/speculation only. It deliberately
  // does NOT clear `promptSuggestion`, so the placeholder can restore the
  // suggestion when the buffer becomes empty again (user types then deletes).
  // Named "abort" (not "dismiss") precisely because the suggestion text
  // survives — see #5145 review.
  const abortPromptSuggestion = useCallback(() => {
    suggestionAbortRef.current?.abort();
    suggestionAbortRef.current = null;
    // Also abort the speculation so it doesn't continue running after abort.
    if (speculationRef.current.status !== 'idle') {
      abortSpeculation(speculationRef.current).catch(() => {});
      speculationRef.current = IDLE_SPECULATION;
    }
  }, []);

  useEffect(
    () =>
      config.onWorkflowModeChange?.(() => {
        if (config.hasWorkflowModeContext()) abortPromptSuggestion();
      }),
    [config, abortPromptSuggestion],
  );

  // Auto-accept indicator — disabled on agent tabs (agents handle their own)
  const llmClient = config.getLlmClient();

  const showAutoAcceptIndicator = useAutoAcceptIndicator({
    config,
    settings,
    addItem: historyManager.addItem,
    onApprovalModeChange: handleApprovalModeChange,
    shouldBlockTab: () => hasTabConsumer,
    disabled: agentViewState.activeView !== 'main',
  });

  const {
    messageQueue,
    pendingSubmissionCount,
    addMessage,
    enqueueGoalTurn,
    peekNextUserBatchKey,
    hasQueuedUserMessages,
    getPendingSubmissionCount,
    claimGoalTurn,
    claimDirectUserAdmission,
    removeGoalTurns,
    popNextSubmission,
    popAllMessages,
    restoreMessages,
    drainQueue,
    addPeerMessage,
    restorePeerMessage,
    drainPeerEntries,
    firstMidTurnTakeablePeerDelivery,
    restorePeerEntries,
  } = useMessageQueue();

  // While a Mod hooks prompt.submit, prompts typed during a turn are not
  // steered into it at a tool boundary: they wait for the turn to end and are
  // sent, and heard by the hooks, then.
  midTurnDrainRef.current = (...args) =>
    getInteractiveModSession(config)?.hearsPrompts ? [] : drainQueue(...args);
  midTurnRestoreRef.current = restoreMessages;
  goalQueueRef.current = {
    peekNextUserBatchKey,
    claimDirectUserAdmission,
    claimGoalTurn,
    hasQueuedUserMessages,
    getPendingSubmissionCount,
    waitForReservationSettlement,
    submissionInFlightRef,
    onSubmissionSettled,
  };

  const releaseQueuedGoalReservations = useCallback(
    (turnKeys: string[]) => {
      let runtime;
      try {
        runtime = config.getGoalRuntime();
      } catch {
        return;
      }
      const previousSettlement = goalReservationSettlementRef.current;
      const settlement = previousSettlement.then(async () => {
        await Promise.all(
          turnKeys.map((turnKey) => runtime.releaseTurn(turnKey)),
        );
      });
      goalReservationSettlementRef.current = settlement.catch((error) => {
        debugLogger.warn(
          `Failed to release queued Goal turns: ${getErrorMessage(error)}`,
        );
      });
    },
    [config],
  );

  const popAllQueuedMessages = useCallback((): string | null => {
    const goalTurnKeys = removeGoalTurns();
    if (goalTurnKeys.length > 0) {
      releaseQueuedGoalReservations(goalTurnKeys);
    }
    const submission = popAllMessages();
    if (submission === null) return null;
    const hasUnknownInput =
      submission.hasUnknownInput ||
      (buffer.text.length > 0 && humanInputProvenanceUnavailableRef.current);
    const draft = restorePasteDraft(
      submission.displayText ?? submission.modelText,
      submission.pasteExpansions ?? new Map(),
      pendingPastes,
    );
    const text = draft.text;
    setPendingPastes(draft.pasteExpansions);
    restoredSubmissionRef.current = {
      ...submission,
      ...(hasUnknownInput ? { hasUnknownInput: true } : {}),
      modelText: text,
      ...(text === submission.modelText
        ? {}
        : { modelSubmission: submission.modelText }),
    };
    submittedPromptProvenanceUnavailableRef.current = false;
    humanInputProvenanceUnavailableRef.current =
      hasUnknownInput === true || submission.humanInput === undefined;
    return text;
  }, [
    popAllMessages,
    releaseQueuedGoalReservations,
    removeGoalTurns,
    pendingPastes,
    buffer.text,
  ]);

  useEffect(() => {
    const host: GoalTurnHost = {
      startGoalTurn: async (input) => {
        enqueueGoalTurn(input);
      },
      preemptGoalTurn: (reason) => {
        removeGoalTurns();
        preemptGoalTurn(reason);
      },
    };
    return config.bindGoalTurnHost(host);
  }, [config, enqueueGoalTurn, preemptGoalTurn, removeGoalTurns]);

  const remoteInput = useRemoteInput();
  useEffect(() => {
    if (!remoteInput) return;
    remoteInput.setSubmitFn((text: string) => {
      addMessage(text);
      return true;
    });
  }, [addMessage, remoteInput]);

  // Cross-session messaging: accepted peer messages enter the same queue as
  // typed input but drain on their own path — the queue marks them peer,
  // and the drain submits them with a send type that skips user-input
  // preprocessing, because the text is peer-authored: a `@path` inside it
  // would otherwise read files into the context with no user interaction.
  // First argument is the model-bound text and must stay the full
  // envelope — it carries the attribution and the authority notice; the
  // one-line form rides along as the display projection, never as the
  // model's copy.
  const peerMessaging = usePeerMessaging();
  useEffect(() => {
    if (!peerMessaging) return;
    peerMessaging.setSubmitFn(
      (modelText: string, displayText: string, delivery) => {
        // Refuse once the queue's pending backlog reaches the cap: peer
        // frames arrive at socket speed but drain at one per turn, and the
        // queue must not grow unboundedly for a busy session.
        if (getPendingSubmissionCount() >= MAX_ACCEPTED_BACKLOG) return false;
        addPeerMessage(modelText, displayText, delivery);
        return true;
      },
    );
    // close() settles whatever is still undecided with a corrective
    // receipt: every consumption and rejection settles its frame out of
    // that set at the pop, the drain or the pin check, so the instance
    // needs no queue-side wiring to tell them apart.
  }, [addPeerMessage, getPendingSubmissionCount, peerMessaging]);

  // Opt-in mid-turn delivery of accepted peer messages. Off by default, and a
  // session with no inbox can never take them, so the drain stays null and the
  // boundary leaves every envelope queued for the idle path.
  midTurnPeerDrainRef.current = usePeerMidTurnDrain({
    peerMessaging,
    enabled: settings.merged.agents?.crossSessionMidTurn === true,
    capacity: peerMidTurnBudgetOf(
      settings.merged.agents?.crossSessionMidTurnBudget,
    ),
    // The same accessor the idle drain and the notification paths read, so
    // the budget is scoped to the session they scope to.
    sessionId: config.getSessionId(),
    drainPeerEntries,
    restorePeerEntries,
    firstMidTurnTakeablePeerDelivery,
    addHistoryItem,
  });

  // Surface parked messages. The model never sees a held message, so
  // without a notice the only symptom is a peer that seems to be ignored.
  // Only ids that are newly held are announced: the gate emits on every
  // change to the set, so announcing every emission would print "held a
  // message" again when /peers released one of three — indistinguishable
  // from a new arrival. Announcements are additionally gated on the set
  // *growing*: once the hold buffer is full, every further frame evicts
  // the oldest while arriving with a fresh id, and announcing those would
  // grow the history (and re-render) once per frame — the leak the hold
  // buffer's ceiling exists to prevent, one layer up.
  const announcedHoldsRef = useRef<ReadonlySet<string>>(new Set());
  const announcedCountRef = useRef(0);
  useEffect(() => {
    if (!peerMessaging) return;
    return peerMessaging.onHeldChange((held) => {
      const announced = announcedHoldsRef.current;
      const fresh = held.filter((entry) => !announced.has(entry.frame.msgId));
      // Track the gate's set exactly, so ids it dropped are forgotten
      // rather than accumulating for the life of the session.
      announcedHoldsRef.current = new Set(
        held.map((entry) => entry.frame.msgId),
      );
      const grew = held.length > announcedCountRef.current;
      announcedCountRef.current = held.length;
      const newest = fresh.at(-1);
      if (!newest || !grew) return;
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text:
            `Held a message from ${
              newest.controller
                ? `a trusted controller (${flattenPeerLabel(
                    newest.controller.label,
                  )})`
                : newest.selfSent
                  ? 'a process this session started'
                  : 'another session'
            } (${describeHoldCause(newest.cause, newest.policyScope)}). ` +
            `${held.length} waiting — /peers to review.`,
        },
        Date.now(),
      );
    });
  }, [historyManager, peerMessaging]);

  // Surface what became of messages this session sent. A 'held' or
  // 'denied' receipt is the only way to learn that a peer's user is
  // sitting on — or threw away — a message the model was told was sent;
  // without it the sender reads silence as delivery. 'delivered' is the
  // expected outcome and is only worth a line when it ends a hold the
  // user already saw announced. Receipts for ids this session never sent,
  // and receipts that repeat a state, are dropped before they reach here
  // — so neither a stranger nor a chatty peer can fill the history with
  // them, and nothing here needs to remember what was announced.
  useEffect(() => {
    if (!peerMessaging) return;
    return peerMessaging.onReceipt((receipt) => {
      const { status, address, previous } = receipt;
      if (status === 'delivered' && previous !== 'held') return;
      // A dropped receipt can stand for a burst, so it says how many
      // rather than repeating itself — the whole reason the far side
      // folded it was to keep a flood from becoming this many lines.
      if (status === 'dropped') {
        const count = receipt.dropped ?? 1;
        const why = receipt.dropReason
          ? ` — ${describeDropReason(receipt.dropReason)}`
          : '';
        // A repeat is the one reason that does not mean "unsent": the
        // receiver turned it away *because* the identical text was
        // already accepted there. Advising a fold would have the model
        // reword it and get the same instruction delivered twice.
        const advice =
          receipt.dropReason === 'duplicate'
            ? count === 1
              ? ' The identical message was accepted there within the last ' +
                `${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s, so there is nothing to re-send.`
              : ' The identical messages were accepted there within the last ' +
                `${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s, so there is nothing to re-send.`
            : count === 1
              ? ' Treat it as unsent; fold what still matters into one later message.'
              : ' Treat them as unsent; fold what still matters into one later message.';
        historyManager.addItem(
          {
            type: MessageType.INFO,
            text:
              count === 1
                ? `Message to ${address}: it was dropped at that session's inbox${why}.${advice}`
                : `Messages to ${address}: ${count} were dropped at that session's inbox${why}.${advice}`,
          },
          Date.now(),
        );
        return;
      }
      // The wire text for `expired` speaks of a held message, which is
      // only right when the message was held. A delivery corrected to
      // expired means the session exited with it unread. An expiry with
      // no delivery at all usually means the message arrived as that
      // session was shutting down — but `previous` records what this
      // sender *heard*, not what the receiver did, and a `held` receipt
      // can be lost to the outbound ceiling under exactly the flood this
      // feature is about, so the claim stays disjunctive and keeps the
      // advice.
      const detail =
        status !== 'expired'
          ? describeDeliveryStatus(status)
          : previous === 'delivered'
            ? 'That session exited before it read your message; it was not delivered.'
            : previous === 'held'
              ? describeDeliveryStatus(status)
              : 'Your message was not delivered; that session was shutting down, or could not keep it. Retry once it is idle.';
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text: `Message to ${address}: ${detail}`,
        },
        Date.now(),
      );
    });
  }, [historyManager, peerMessaging]);

  // Say when a peer is being turned away at this session's own inbox.
  // Already throttled to one line per sender per minute, carrying the
  // count of what it stands for: a message about a flood that scaled
  // with the flood would do to the transcript what the flood was going
  // to do anyway.
  useEffect(() => {
    if (!peerMessaging) return;
    return peerMessaging.onDropped(({ frame, origin, reason, suppressed }) => {
      const name = flattenPeerLabel(frame.fromName ?? '');
      const address = frame.from ? flattenPeerLabel(frame.from) : '';
      // Same attribution the delivered envelope uses, and for the same
      // reason: a controller is named by the label its user gave it, and
      // a sender's own `fromName` never decides which of the three this
      // line calls it.
      // The trust category first, then whatever the sender called itself.
      // `fromName` is peer-chosen and not unique, so a line that led with
      // it could read as the user's own session — and the two sibling
      // lines (the held notice above, and the delivered envelope) both
      // state the category.
      const who =
        name.length > 0 ? (address ? `${name} (${address})` : name) : address;
      const selfSentWho = name || address;
      const sender = origin.controller
        ? `a trusted controller (${flattenPeerLabel(origin.controller.label)})`
        : origin.selfSent
          ? selfSentWho
            ? `a process this session started (${selfSentWho})`
            : 'a process this session started'
          : who
            ? `another session (${who})`
            : 'another session';
      // A rate limit has two walls and the verdict does not say which, so
      // the wording names the one thing that is certainly true: this
      // session is over its limit. Asserting the *sender's* own rate
      // would accuse a peer that sent one message while somebody else
      // filled the shared bucket.
      const cause =
        reason === 'rate-limited'
          ? 'this session is taking peer messages faster than it accepts them'
          : reason === 'duplicate'
            ? `it repeated its previous message within ${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} s`
            : "this session's queue of undelivered peer messages is full";
      historyManager.addItem(
        {
          type: MessageType.INFO,
          text:
            `Dropped a message from ${sender}: ${cause}.` +
            // Not "similar": once the session-wide notice budget is spent
            // the count carries other senders' and other reasons' drops
            // too, and naming one peer beside a total that is not its own
            // is how the wrong peer gets blamed for a flood.
            (suppressed > 0
              ? ` (+${suppressed} more dropped during this notice window)`
              : ''),
        },
        Date.now(),
      );
    });
  }, [historyManager, peerMessaging]);

  // Say so when the inbox could not bind. With the feature on, a session
  // without an inbox is unreachable, and its only other symptom is peers
  // reporting it absent — a problem the user would otherwise discover
  // from the wrong side. One line, once, with the cause and what to do.
  const peerInboxFailure = usePeerInboxFailure();
  const announcedInboxFailureRef = useRef(false);
  useEffect(() => {
    if (!peerInboxFailure || announcedInboxFailureRef.current) return;
    announcedInboxFailureRef.current = true;
    historyManager.addItem(
      {
        type: MessageType.ERROR,
        text: `Cross-session messaging is OFF for this session — the inbox could not bind: ${describePeerInboxFailure(peerInboxFailure)}`,
      },
      Date.now(),
    );
  }, [historyManager, peerInboxFailure]);

  // A held message may only be waiting on a mode mismatch, so re-run the
  // gate whenever the approval mode changes rather than making the user
  // approve something the new mode would have accepted outright.
  const approvalModeForPeers = config.getApprovalMode();
  useEffect(() => {
    peerMessaging?.reevaluate('approval-mode-changed');
  }, [approvalModeForPeers, peerMessaging]);

  // Both settings reload live (`requiresRestart: false`). Policy and expiry
  // change the verdict for parked messages; a scope-only change refreshes
  // the explanation shown for them. Nothing else re-runs the gate: parking
  // under `never` arms no timer at all, so a later edit to `1m` would
  // otherwise leave the backlog held until session exit while `/peers`
  // counted down from the new value.
  //
  // Keyed on the parsed lifetime, policy, and effective scope rather than
  // on any settings edit, because `reevaluate` also settles a parked backlog
  // as `denied` under a refuse policy -- an unrelated key edit must not
  // discard the user's backlog.
  const heldExpiryForPeers = parseHeldExpiry(
    settings.merged.agents?.crossSessionHeldExpiry,
  );
  const inboundPolicyForPeers = settings.merged.agents?.crossSessionInbound;
  const inboundPolicyScopeForPeers = inboundPolicyScope(settings);
  useEffect(() => {
    peerMessaging?.reevaluate('held-expiry-changed');
  }, [
    heldExpiryForPeers,
    inboundPolicyForPeers,
    inboundPolicyScopeForPeers,
    peerMessaging,
  ]);

  // Notify remote input watcher when TUI becomes idle so it can
  // retry queued commands that were deferred while TUI was busy.
  useEffect(() => {
    if (!remoteInput) return;
    if (streamingState === StreamingState.Idle) {
      remoteInput.notifyIdle();
    }
  }, [remoteInput, streamingState]);

  // Dual-output tool-confirmation bridge.
  //
  // When a tool call enters awaiting_approval we emit a `control_request`
  // (subtype: can_use_tool) on the dual-output channel so an external
  // consumer can decide. Whichever side resolves first (TUI native UI or
  // `confirmation_response` written to --input-file) wins; we always emit
  // a `control_response` mirroring the final decision so observers stay in
  // sync.
  const dualOutput = useDualOutput();
  const confirmRequestMap = useRef(new Map<string, string>()); // requestId → callId
  const confirmCallIdMap = useRef(new Map<string, string>()); // callId → requestId
  const confirmEmitted = useRef(new Set<string>());

  useEffect(() => {
    if (!dualOutput || !dualOutput.isConnected) return;
    for (const tc of pendingToolCalls) {
      if (
        tc.status === 'awaiting_approval' &&
        !confirmEmitted.current.has(tc.request.callId)
      ) {
        const requestId = crypto.randomUUID();
        confirmRequestMap.current.set(requestId, tc.request.callId);
        confirmCallIdMap.current.set(tc.request.callId, requestId);
        confirmEmitted.current.add(tc.request.callId);
        dualOutput.emitPermissionRequest(
          requestId,
          tc.request.name,
          tc.request.callId,
          tc.request.args,
          null,
          buildPermissionSuggestions(tc.confirmationDetails),
        );
      }
    }
    // Detect tools that left awaiting_approval (TUI-native resolution) so we
    // can emit a matching control_response back to external consumers.
    for (const [callId, requestId] of confirmCallIdMap.current) {
      const tc = pendingToolCalls.find((t) => t.request.callId === callId);
      if (
        tc &&
        tc.status !== 'awaiting_approval' &&
        confirmEmitted.current.has(callId)
      ) {
        const allowed = tc.status !== 'cancelled' && tc.status !== 'error';
        dualOutput.emitControlResponse(requestId, allowed);
        confirmRequestMap.current.delete(requestId);
        confirmCallIdMap.current.delete(callId);
        confirmEmitted.current.delete(callId);
      }
    }
  }, [dualOutput, pendingToolCalls]);

  // Keep latest state in refs so the confirmation handler (registered once)
  // always reads current values without needing re-registration.
  const pendingToolCallsRef = useRef(pendingToolCalls);
  pendingToolCallsRef.current = pendingToolCalls;
  const dualOutputRef = useRef(dualOutput);
  dualOutputRef.current = dualOutput;

  // Route confirmation_response commands written to --input-file back into
  // the tool's onConfirm handler. Registered once (deps: [remoteInput]) to
  // avoid teardown/re-registration churn on every pendingToolCalls change.
  useEffect(() => {
    if (!remoteInput) return;
    remoteInput.setConfirmationHandler(
      (requestId: string, allowed: boolean) => {
        const callId = confirmRequestMap.current.get(requestId);
        if (!callId) {
          dualOutputRef.current?.emitControlError(
            requestId,
            'unknown request_id (already resolved, cancelled, or never issued)',
          );
          return;
        }
        const tc = pendingToolCallsRef.current.find(
          (t) =>
            t.request.callId === callId && t.status === 'awaiting_approval',
        );
        if (!tc) {
          dualOutputRef.current?.emitControlError(
            requestId,
            'tool call is no longer awaiting approval',
          );
          return;
        }
        const waitingTc = tc as WaitingToolCall;
        if (!waitingTc.confirmationDetails?.onConfirm) {
          dualOutputRef.current?.emitControlError(
            requestId,
            'tool call has no onConfirm handler',
          );
          return;
        }
        void waitingTc.confirmationDetails.onConfirm(
          allowed
            ? ToolConfirmationOutcome.ProceedOnce
            : ToolConfirmationOutcome.Cancel,
        );
        // Do NOT clean up maps here — let the mirror useEffect (line ~870)
        // detect the state transition and emit control_response + clean up,
        // keeping the emission path symmetric for both TUI-native and
        // external-initiated resolutions.
      },
    );

    return () => {
      remoteInput.setConfirmationHandler(() => {});
    };
  }, [remoteInput]);

  // Callback for handling final submit (must be after addMessage from useMessageQueue)
  const handleFinalSubmit = useCallback(
    (
      submittedValue: string,
      options?: {
        deferUntilIdle?: boolean;
        submittedPrompt?: string;
        displayText?: string;
        humanInput?: HumanPromptInput;
        pasteExpansions?: ReadonlyMap<string, string>;
      },
    ) => {
      const consumesComposerState = options !== undefined;
      const pasteExpansions = consumesComposerState
        ? (options?.pasteExpansions ?? pendingPastes)
        : undefined;
      const restoredSubmission = consumesComposerState
        ? restoredSubmissionRef.current
        : null;
      const submittedPromptProvenanceUnavailable =
        consumesComposerState &&
        submittedPromptProvenanceUnavailableRef.current;
      const humanInputProvenanceUnavailable =
        consumesComposerState && humanInputProvenanceUnavailableRef.current;
      if (consumesComposerState) {
        restoredSubmissionRef.current = null;
        submittedPromptProvenanceUnavailableRef.current = false;
        humanInputProvenanceUnavailableRef.current = false;
        setPendingPastes(new Map());
      }
      let displayText = options?.displayText;
      const unchangedRestoredSubmission =
        restoredSubmission !== null &&
        restoredSubmission.modelText === (displayText ?? submittedValue);
      let humanInput = shellModeActive
        ? undefined
        : unchangedRestoredSubmission
          ? restoredSubmission.humanInput
          : humanInputProvenanceUnavailable ||
              (restoredSubmission !== null &&
                (restoredSubmission.hasUnknownInput ||
                  restoredSubmission.humanInput === undefined))
            ? undefined
            : options?.humanInput;
      const hasUnknownInput = unchangedRestoredSubmission
        ? restoredSubmission.hasUnknownInput
        : undefined;
      const submittedPromptCandidate = options?.submittedPrompt;
      const provenanceEnabled =
        !vimEnabled && submittedPromptCandidate !== undefined;
      const trimmedSubmittedPrompt = submittedPromptCandidate?.trim();
      const submittedPrompt = submittedPromptProvenanceUnavailable
        ? undefined
        : !provenanceEnabled
          ? undefined
          : restoredSubmission === null
            ? trimmedSubmittedPrompt || undefined
            : unchangedRestoredSubmission
              ? restoredSubmission.submittedPrompt
              : undefined;
      if (restoredSubmission !== null || submittedPromptProvenanceUnavailable) {
        setBufferText('', { clearUndoHistory: true });
      }

      if (pasteExpansions?.size && options?.pasteExpansions === undefined) {
        submittedValue = expandPendingPastePlaceholders(
          submittedValue,
          pasteExpansions,
        );
      }

      // Route to active in-process agent if viewing a sub-agent tab.
      if (agentViewState.activeView !== 'main') {
        const agent = agentViewState.agents.get(agentViewState.activeView);
        if (agent) {
          agent.interactiveAgent.enqueueMessage(submittedValue.trim(), 'user');
          return;
        }
      }
      const userPromptText = submittedValue;
      if (isSlashCommand(userPromptText) || isBtwCommand(userPromptText)) {
        humanInput = undefined;
      }
      // A cancelled turn comes back to the composer as the user's own text;
      // re-send the model-bound copy so its consumed notice is not lost.
      if (
        unchangedRestoredSubmission &&
        restoredSubmission.modelSubmission !== undefined
      ) {
        submittedValue = restoredSubmission.modelSubmission;
      }
      // Quit must bypass reminders and the message queue so it can stop an
      // active stream without consuming one-shot session state.
      if (
        ['/quit', '/exit', 'exit', 'quit', ':q', ':q!', ':wq', ':wq!'].includes(
          userPromptText.trim(),
        )
      ) {
        void handleSlashCommand('/quit');
        return;
      }
      // Heuristically mirror the downstream input classification (see
      // consumesContextAnnouncementLatch) so the latch is consumed by the
      // submission most likely to start the first main model turn. This is a
      // prediction, not an admission guarantee: rare post-admission aborts
      // (ESC, expansion errors) and built-in submit_prompt commands without
      // the modelInvocable flag are not re-armed here; consuming at the true
      // admission choke point is a deeper refactor deferred for this feature.
      // Known gap: /cd, /directory add, and performMemoryRefresh swap the
      // attached context-file set within the same session but do not re-arm
      // the latch, so the new file set is never announced after the first
      // prompt consumes it. A self-healing latch that watches the
      // context-file set would cover these centrally; deferred as a
      // follow-up. (/restore and same-id /resume are handled by the
      // loadHistory wrapper above.)
      const trimmedPrompt = userPromptText.trim();
      if (
        !contextFilesAnnouncedRef.current &&
        consumesContextAnnouncementLatch(trimmedPrompt, {
          shellModeActive,
          slashCommands,
        })
      ) {
        const contextFilePaths = config.getContextFilePaths();
        if (contextFilePaths.length > 0) {
          // Consume the latch only when something was actually announced;
          // files attached before the first prompt still get their one-shot
          // notice. Files attached after (e.g. /directory add,
          // performMemoryRefresh) are a known gap — see above.
          contextFilesAnnouncedRef.current = true;
          historyManager.addItem(
            {
              type: MessageType.INFO,
              text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} ${contextFilePaths.join(', ')}`,
            },
            Date.now(),
          );
        }
      }
      // Shell-mode submissions go to bash, not the model: a leading
      // `<system-reminder>` is a syntax error there, and consuming the
      // one-shot notice here would drop it before any model turn ever sees
      // it. Leave it armed for the next model-bound prompt (#11626).
      const recoveredAgentsNotice =
        !shellModeActive &&
        !isSlashCommand(userPromptText) &&
        !isBtwCommand(userPromptText)
          ? config.consumePendingRecoveredAgentsNotice()
          : null;
      if (recoveredAgentsNotice) {
        submittedValue =
          `<system-reminder>\n${recoveredAgentsNotice}\n</system-reminder>\n\n` +
          submittedValue;
      }
      // Phase C: one-shot worktree restore reminder. Set during --resume
      // when the persisted sidecar names a live worktree. We only inject
      // on top-level user prompts (not btw-during-response, not slash
      // commands, not shell-mode commands — those go through different
      // paths). Once consumed, clear the ref so subsequent prompts aren't
      // repeatedly prefixed; a skipped shell-mode submission leaves the
      // ref armed for the next model-bound prompt (#11626).
      const worktreeNotice = pendingWorktreeNoticeRef.current;
      if (
        worktreeNotice &&
        !shellModeActive &&
        !isSlashCommand(submittedValue)
      ) {
        pendingWorktreeNoticeRef.current = null;
        submittedValue =
          `<system-reminder>\n${worktreeNotice}\n</system-reminder>\n\n` +
          submittedValue;
      }
      // The Workflow tool description states the size guideline it was built
      // with. When the user changes the setting mid-session, say so on the next
      // prompt the model reads, and move the runtime thresholds with it.
      if (
        config.isWorkflowsEnabled() &&
        !shellModeActive &&
        !isSlashCommand(userPromptText) &&
        !isBtwCommand(userPromptText)
      ) {
        const currentSizeGuideline = resolveWorkflowSizeGuidelineSetting(
          settings.merged.tools?.workflowSizeGuideline,
        );
        const sizePrefix = buildWorkflowSizeGuidelineChangePrefix(
          announcedWorkflowSizeGuidelineRef.current ??
            config.getWorkflowSizeGuideline(),
          currentSizeGuideline,
        );
        announcedWorkflowSizeGuidelineRef.current = currentSizeGuideline;
        if (sizePrefix) {
          config.setWorkflowSizeGuideline(
            currentSizeGuideline.isDefault
              ? undefined
              : currentSizeGuideline.size,
          );
          submittedValue = sizePrefix + submittedValue;
        }
      }
      // The one-shot notices above are model-only context; whenever one was
      // added and no projection already carries the composer text, keep it in
      // displayText without fabricating submittedPrompt provenance (#11553).
      if (
        submittedPrompt === undefined &&
        displayText === undefined &&
        submittedValue !== userPromptText
      ) {
        displayText = userPromptText;
      }
      const submissionMetadata =
        displayText !== undefined ||
        humanInput !== undefined ||
        pasteExpansions?.size
          ? ([
              {
                displayText,
                humanInput,
                ...(hasUnknownInput ? { hasUnknownInput: true } : {}),
                ...(pasteExpansions?.size ? { pasteExpansions } : {}),
              },
            ] as const)
          : ([] as const);
      if (options?.deferUntilIdle) {
        addMessage(
          submittedValue,
          true,
          submittedPrompt,
          shellModeActive,
          ...submissionMetadata,
        );
        return;
      }
      if (
        streamingState === StreamingState.Responding &&
        isSlashCommand(userPromptText) &&
        parseSlashCommand(userPromptText, slashCommands).commandToExecute
          ?.canRunDuringStreaming
      ) {
        void handleSlashCommand(userPromptText);
        return;
      }
      if (
        streamingState === StreamingState.Responding &&
        isBtwCommand(submittedValue)
      ) {
        void Promise.resolve(
          submitQuery(submittedValue, SendMessageType.UserQuery, undefined, {
            ...(submittedPrompt === undefined ? {} : { submittedPrompt }),
            displayText,
            ...(pasteExpansions?.size ? { pasteExpansions } : {}),
            onAdmissionFailed: () => {
              addMessage(
                submittedValue,
                true,
                submittedPrompt,
                shellModeActive,
                ...(displayText === undefined && !pasteExpansions?.size
                  ? ([] as const)
                  : ([
                      {
                        displayText,
                        ...(pasteExpansions?.size ? { pasteExpansions } : {}),
                      },
                    ] as const)),
              );
            },
          }),
        ).catch((error) => {
          debugLogger.warn('Failed to admit /btw submission', error);
        });
        return;
      }

      // Check if speculation has results for this submission
      const spec = speculationRef.current;
      const needsWorkflowIntent =
        spec.status === 'completed' &&
        spec.suggestion === submittedValue &&
        resolveWorkflowIntent(config, humanInput) !== null;
      if (
        spec.status !== 'idle' &&
        spec.suggestion === submittedValue &&
        spec.status === 'completed' &&
        !needsWorkflowIntent &&
        !config.hasWorkflowModeContext()
      ) {
        // Accept completed speculation: inject messages and apply files
        acceptSpeculation(spec, llmClient)
          .then((result) => {
            logSpeculation(
              config,
              new SpeculationEvent({
                outcome: 'accepted',
                turns_used: spec.messages.filter((m) => m.role === 'model')
                  .length,
                files_written: result.filesApplied.length,
                tool_use_count: spec.toolUseCount,
                duration_ms: Date.now() - spec.startTime,
                boundary_type: spec.boundary?.type,
                had_pipelined_suggestion: !!result.nextSuggestion,
              }),
            );
            // Speculation completed fully (no boundary) — render results in UI
            {
              const now = Date.now();

              // Render each speculated message as the appropriate HistoryItem
              for (let mi = 0; mi < result.messages.length; mi++) {
                const msg = result.messages[mi];
                if (msg.role === 'user' && msg.parts) {
                  // Check if this is a tool result (functionResponse) or user text
                  const hasText = msg.parts.some(
                    (p) => p.text && !p.functionResponse,
                  );
                  if (hasText) {
                    const text = msg.parts
                      .map((p) => p.text ?? '')
                      .filter(Boolean)
                      .join('');
                    if (text) {
                      historyManager.addItem(
                        { type: 'user' as const, text },
                        now,
                      );
                    }
                  }
                  // functionResponse parts are rendered as part of the tool_group below
                } else if (msg.role === 'model' && msg.parts) {
                  // Extract text and tool calls separately
                  const textParts = msg.parts
                    .filter((p) => p.text && !p.functionCall)
                    .map((p) => p.text!)
                    .join('');
                  const toolCalls = msg.parts.filter((p) => p.functionCall);

                  if (textParts) {
                    historyManager.addItem(
                      { type: 'gemini' as const, text: textParts },
                      now,
                    );
                  }

                  if (toolCalls.length > 0) {
                    // Find matching tool results from the next message
                    const nextMsg = result.messages[mi + 1];
                    const toolResults =
                      nextMsg?.parts?.filter((p) => p.functionResponse) ?? [];

                    const tools = buildSpeculativeToolDisplays(
                      toolCalls,
                      toolResults,
                    );

                    const toolGroupItem: HistoryItemWithoutId = {
                      type: 'tool_group' as const,
                      tools,
                    };
                    historyManager.addItem(toolGroupItem, now);
                  }
                }
              }
            }
            if (result.nextSuggestion) {
              setPromptSuggestion(result.nextSuggestion);
            }
          })
          .catch(() => {
            // Fallback: submit normally
            addMessage(
              submittedValue,
              false,
              submittedPrompt,
              shellModeActive,
              ...submissionMetadata,
            );
          });
        speculationRef.current = IDLE_SPECULATION;
        return;
      }

      // Automatic speculation never received the current human intent.
      if (
        spec.status === 'running' ||
        needsWorkflowIntent ||
        (spec.status !== 'idle' && config.hasWorkflowModeContext())
      ) {
        abortSpeculation(spec).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }

      if (
        streamingState === StreamingState.Idle &&
        !isProcessing &&
        isSlashCommand(submittedValue)
      ) {
        void Promise.resolve(
          submitQuery(submittedValue, SendMessageType.UserQuery, undefined, {
            submittedPrompt,
            displayText,
            ...(pasteExpansions?.size ? { pasteExpansions } : {}),
          }),
        ).catch((error) => {
          debugLogger.warn('Failed to admit slash command', error);
        });
        return;
      }

      addMessage(
        submittedValue,
        false,
        submittedPrompt,
        shellModeActive,
        ...submissionMetadata,
      );
    },
    [
      addMessage,
      agentViewState,
      streamingState,
      isProcessing,
      submitQuery,
      handleSlashCommand,
      slashCommands,
      config,
      llmClient,
      historyManager,
      settings.merged.tools?.workflowSizeGuideline,
      setBufferText,
      shellModeActive,
      vimEnabled,
      pendingPastes,
    ],
  );

  const handleArenaModelsSelected = useCallback(
    (models: string[]) => {
      const value = models.join(',');
      buffer.setText(`/arena start --models ${value} `);
      closeArenaDialog();
    },
    [buffer, closeArenaDialog],
  );

  // Welcome back functionality (must be after handleFinalSubmit)
  const {
    welcomeBackInfo,
    showWelcomeBackDialog,
    welcomeBackChoice,
    handleWelcomeBackSelection,
    handleWelcomeBackClose,
  } = useWelcomeBack(config, handleFinalSubmit, buffer, settings.merged);

  const pendingHistoryItems = useMemo(
    () => [...pendingSlashCommandHistoryItems, ...pendingLlmHistoryItems],
    [pendingSlashCommandHistoryItems, pendingLlmHistoryItems],
  );
  const rawStickyTodos = useMemo(
    () => getStickyTodos(historyManager.history, pendingHistoryItems),
    [historyManager.history, pendingHistoryItems],
  );
  const stickyTodos = useStableStickyTodos(rawStickyTodos);
  const hasExecutingTool = isToolExecuting(pendingHistoryItems);
  const hasPendingCompression = isCompressionPending(pendingHistoryItems);

  // Terminal tab progress bar (OSC 9;4) for iTerm2/Ghostty
  useTerminalProgress(streamingState, hasExecutingTool);

  cancelHandlerRef.current = useCallback(
    (info?: CancelSubmitInfo) => {
      // Combine the React-state pending items (slash command, retry countdown,
      // tool group, etc.) with the synchronous snapshot of the LLM pending
      // item from `useLlmStream`. The snapshot closes the race where a
      // stream chunk just set `pendingHistoryItem` but the consumer's React
      // state still reads as empty — without it, auto-restore could wrongly
      // truncate just-committed meaningful content.
      const pendingHistoryItems: HistoryItemWithoutId[] = [
        ...pendingSlashCommandHistoryItems,
        ...pendingLlmHistoryItems,
      ];
      if (info?.pendingItem) {
        pendingHistoryItems.push(info.pendingItem);
      }
      const draftWasEmpty = buffer.text.length === 0;

      // Always drain the queue back into the buffer (claude-code parity:
      // popAllEditable preserves queued text on every cancel path, including
      // tool-execution cancels — never silently drop the user's queued work).
      const goalTurnKeys = removeGoalTurns();
      if (goalTurnKeys.length > 0) {
        releaseQueuedGoalReservations(goalTurnKeys);
      }
      const popped = popAllMessages();
      if (popped) {
        const hasUnknownInput =
          popped.hasUnknownInput ||
          (!draftWasEmpty && humanInputProvenanceUnavailableRef.current);
        // Same contract as the auto-restore path below: the buffer holds the
        // user's own text, and the model-bound copy rides along so an
        // unchanged resubmit keeps the one-shot notice (#11553).
        const draft = restorePasteDraft(
          popped.displayText ?? popped.submittedPrompt ?? popped.modelText,
          popped.pasteExpansions ?? new Map(),
          pendingPastes,
        );
        const restoredText = draft.text;
        setPendingPastes(draft.pasteExpansions);
        restoredSubmissionRef.current = {
          modelText: restoredText,
          submittedPrompt: popped.submittedPrompt,
          displayText: popped.displayText,
          humanInput: popped.humanInput,
          ...(hasUnknownInput ? { hasUnknownInput: true } : {}),
          ...(popped.pasteExpansions?.size
            ? { pasteExpansions: popped.pasteExpansions }
            : {}),
          modelSubmission: popped.modelText,
        };
        submittedPromptProvenanceUnavailableRef.current = false;
        humanInputProvenanceUnavailableRef.current =
          hasUnknownInput === true || popped.humanInput === undefined;
        const currentText = buffer.text;
        buffer.setText(
          currentText ? `${restoredText}\n${currentText}` : restoredText,
        );
      }

      // A cancelled Goal continuation turn appended its synthetic prompt to
      // the chat history but has no UI user item (lastTurnUserItem is null),
      // so the auto-restore branch below bails out before its orphan strip
      // runs. Strip the orphaned prompt here; otherwise appendCuratedContent
      // merges the user's NEXT real message into the "no new real user input"
      // preamble. A Mod's own prompt is stripped the same way: the person
      // stopped it, so the next prompt must not reach the model behind it.
      // Safe even if the turn already produced a model response: the strip
      // only pops trailing user entries, and a responded prompt is not
      // trailing.
      if (info?.wasGoalTurn || info?.wasModPromptTurn) {
        llmClient?.stripOrphanedUserEntriesFromHistory?.(true);
      }

      // Restore-on-cancel: pull the just-submitted prompt back into the input
      // box when it is safe to do so. If nothing meaningful was produced,
      // also rewind the stranded "user prompt + Request cancelled." pair. If
      // output exists, keep the transcript and restore only the editable text.
      //
      // Guards (all required):
      //   - Buffer was empty before the queue drain (don't clobber typed-during-
      //     loading text).
      //   - Queue was empty (popped === null): if the user queued more input,
      //     they've moved on — don't undo their previous prompt.
      //   - No pending foreground tool work, even before a row appears.
      //     A tool_group counts as output even after completion or cancellation.
      //   - No pending stream item carries meaningful content.
      //   - Items committed AFTER the last user prompt are all synthetic
      //     (info/error/warning/cancel notice).
      //
      // truncateToItem is functional setState — it observes the latest queued
      // history, including any INFO/pending item just appended by
      // cancelOngoingRequest, and slices them all off together with the user
      // item. No flicker because React batches with the same render pass.
      // Use DEBUG=1 to see which guard prevented auto-restore.
      if (!draftWasEmpty) {
        debugLogger.debug('auto-restore bail: buffer was non-empty');
        return;
      }
      if (popped !== null) {
        debugLogger.debug(
          'auto-restore bail: queue had items (drained to buffer)',
        );
        return;
      }

      // The cancelled turn must have added a `user` history item itself —
      // Cron / Notification / slash submit_prompt / Retry paths submit
      // without pushing a user item, so they have no prompt to restore.
      const cancelledTurnUserItem = info?.lastTurnUserItem;
      if (cancelledTurnUserItem == null) {
        debugLogger.debug(
          'auto-restore bail: cancelled turn did not add a user history item',
        );
        return;
      }
      const restoreCancelledPrompt = () => {
        const draft = restorePasteDraft(
          cancelledTurnUserItem.text,
          cancelledTurnUserItem.pasteExpansions ?? new Map(),
          pendingPastes,
        );
        setPendingPastes(draft.pasteExpansions);
        restoredSubmissionRef.current = {
          modelText: draft.text,
          displayText: draft.text,
          ...(cancelledTurnUserItem.pasteExpansions?.size
            ? { pasteExpansions: cancelledTurnUserItem.pasteExpansions }
            : {}),
          humanInput: cancelledTurnUserItem.humanInput,
          ...(cancelledTurnUserItem.hasUnknownInput
            ? { hasUnknownInput: true }
            : {}),
          ...(cancelledTurnUserItem.submittedPrompt === undefined
            ? {}
            : { submittedPrompt: cancelledTurnUserItem.submittedPrompt }),
          ...(cancelledTurnUserItem.modelText === undefined
            ? {}
            : { modelSubmission: cancelledTurnUserItem.modelText }),
        };
        submittedPromptProvenanceUnavailableRef.current = false;
        humanInputProvenanceUnavailableRef.current =
          cancelledTurnUserItem.hasUnknownInput === true ||
          cancelledTurnUserItem.humanInput === undefined;
        buffer.setText(draft.text);
      };

      if (
        info?.hasPendingToolWork ||
        pendingHistoryItems.some((item) => item.type === 'tool_group')
      ) {
        debugLogger.debug(
          'auto-restore bail: tool work is preparing, executing, or committed',
        );
        return;
      }

      // Synchronous "did the turn produce any content event" flag from
      // useLlmStream. Catches the race where the pre-cancel flush
      // committed gemini_content via addItem and a later thought event
      // overwrote pendingHistoryItem with a synthetic value — the
      // committed text isn't in historyRef.current yet (React hasn't
      // re-rendered), so the trailing-only-synthetic check below would
      // otherwise pass and we'd wrongly truncate the committed content.
      if (info?.turnProducedMeaningfulContent) {
        debugLogger.debug(
          'auto-restore: preserving streamed output and restoring prompt text',
        );
        restoreCancelledPrompt();
        return;
      }
      if (pendingHistoryItems.some((item) => !isSyntheticHistoryItem(item))) {
        debugLogger.debug(
          'auto-restore bail: pending stream item has meaningful content',
        );
        return;
      }

      const history = historyRef.current;
      const lastUserIdx = findLastUserItemIndex(history);
      if (lastUserIdx === -1) {
        debugLogger.debug('auto-restore bail: no user item in history');
        return;
      }
      if (!itemsAfterAreOnlySynthetic(history, lastUserIdx)) {
        debugLogger.debug(
          'auto-restore: preserving committed output and restoring prompt text',
        );
        restoreCancelledPrompt();
        return;
      }

      const lastUserItem = history[lastUserIdx];
      if (lastUserItem.type !== 'user') {
        debugLogger.debug(
          'auto-restore bail: lastUserItem type narrowing failed (unexpected)',
        );
        return;
      }
      // Identity match: the user item we're rewinding has to be the one
      // this turn added. Use ID (not just text) so a consecutive-
      // duplicate user submit — where `addItem` skipped insertion but
      // still returned a fresh id — doesn't make this guard wrongly
      // match an older identical-text USER row. Text is checked too as
      // a cheap sanity belt.
      if (
        lastUserItem.id !== cancelledTurnUserItem.id ||
        lastUserItem.text !== cancelledTurnUserItem.text
      ) {
        debugLogger.debug(
          'auto-restore bail: lastUserItem identity does not match cancelled-turn user item',
        );
        return;
      }
      debugLogger.debug(
        'auto-restore: rewinding cancelled turn and restoring prompt',
      );
      historyManager.truncateToItem(lastUserItem.id);
      // Repaint the terminal so the cancelled `> prompt` and trailing
      // INFO disappear from the static-rendered transcript. Ink's
      // `<Static>` region is append-only — once a line has been printed,
      // shrinking the underlying array doesn't unprint it. `refreshStatic`
      // writes the ANSI clear-terminal escape AND bumps the static
      // remount key so the next render reprints only the truncated
      // history. Matches what `/clear` and `handleClearScreen` do for
      // the same reason. Skipping this leaves the user seeing the
      // cancelled prompt twice — once in scrollback and once pre-filled
      // in the input buffer.
      refreshStatic();
      restoreCancelledPrompt();
      // Third cleanup leg: the in-memory chat history. `LlmChat`
      // appends the user content before the stream generator runs, and
      // the abort path doesn't pop it. Without this strip, the NEXT
      // request's wire payload would carry the cancelled prompt as an
      // orphan user turn alongside the new one — model context would
      // contradict what the UI told the user was rewound. Mirrors the
      // existing strip in the Retry submit path
      // (LlmClient.sendMessageStream).
      llmClient?.stripOrphanedUserEntriesFromHistory?.(true);
      // Also undo the cross-session ↑-history disk entry written by
      // useLlmStream's `logger.logMessage` — otherwise
      // getPreviousUserMessages would resurrect the cancelled prompt next
      // session. Fire-and-forget; the UI restore must not block on disk
      // I/O. Logger.removeLastUserMessage already swallows internal
      // errors and returns false, but attach a .catch as defence so a
      // future code path that throws doesn't surface as an
      // UnhandledPromiseRejection.
      if (info?.canUndoLastLoggedUserMessage) {
        void logger?.removeLastUserMessage().catch((err: unknown) => {
          debugLogger.debug('Failed to undo cancelled prompt from log:', err);
        });
        refreshPastUserMessages();
      }
    },
    [
      buffer,
      pendingPastes,
      popAllMessages,
      releaseQueuedGoalReservations,
      removeGoalTurns,
      historyManager,
      logger,
      llmClient,
      refreshStatic,
      refreshPastUserMessages,
      pendingSlashCommandHistoryItems,
      pendingLlmHistoryItems,
    ],
  );

  const handleClearScreen = useCallback(() => {
    clearPendingStateRef.current();
    // Ctrl-L wipes the emitted INFO item without a session switch, so re-arm
    // the latch or the remaining attached files go unannounced afterwards.
    contextFilesAnnouncedRef.current = false;
    historyManager.clearItems();
    clearScreen();
    remountStaticHistory();
  }, [historyManager, remountStaticHistory]);

  const submitVimPrompt = useCallback(
    (text: string) => {
      buffer.setText('');
      handleFinalSubmit(text, {
        displayText: text,
        humanInput: {
          text: expandPendingPastePlaceholders(text, pendingPastes),
        },
      });
    },
    [buffer, handleFinalSubmit, pendingPastes],
  );
  // Vim's Enter bypasses the composer, so route it through the submit path
  // the composer registers: large-paste expansion, the submit epoch and the
  // stash cleanup all live there.
  const promptSubmitRef = useRef<((value: string) => void) | null>(null);
  const registerPromptSubmit = useCallback(
    (handler: ((value: string) => void) | null) => {
      promptSubmitRef.current = handler;
    },
    [],
  );
  const handleVimSubmit = useCallback(
    (value: string) => {
      const submit = promptSubmitRef.current;
      if (submit) {
        submit(value);
        return;
      }
      submitVimPrompt(value);
    },
    [submitVimPrompt],
  );
  const { handleInput: vimHandleInput, ownsEscape: vimOwnsEscape } = useVim(
    buffer,
    handleVimSubmit,
    invalidateSubmittedPromptProvenance,
  );

  /**
   * Determines if the input prompt should be active and accept user input.
   * Input is disabled during:
   * - Configuration and chat initialization
   * - Initialization errors
   * - Slash command processing, except pending compression where input can queue
   * - Tool confirmations (WaitingForConfirmation state)
   * - Any future streaming states not explicitly allowed
   */
  const isInputActive = isInputActiveForState({
    isConfigInitialized,
    initError,
    isProcessing,
    hasPendingCompression,
    streamingState,
  });

  const isFocused = useFocus();
  useBracketedPaste();

  useAwaySummary({
    enabled: settings.merged.general?.showSessionRecap ?? false,
    config,
    isFocused,
    isIdle: streamingState === StreamingState.Idle,
    addItem: historyManager.addItem,
    history: historyManager.history,
    awayThresholdMinutes:
      settings.merged.general?.sessionRecapAwayThresholdMinutes,
  });

  // Context file names computation
  const contextFileNames = useMemo(() => {
    const fromSettings = settings.merged.context?.fileName;
    return fromSettings
      ? Array.isArray(fromSettings)
        ? fromSettings
        : [fromSettings]
      : getAllMemoryFilenames();
  }, [settings.merged.context?.fileName]);
  // Initial prompt handling
  const initialPrompt = useMemo(() => config.getQuestion(), [config]);
  const initialPromptSubmitted = useRef(false);

  useEffect(() => {
    if (
      initialPrompt &&
      isConfigInitialized &&
      !initialPromptSubmitted.current &&
      !isAuthenticating &&
      !isAuthDialogOpen &&
      !isThemeDialogOpen &&
      !isEditorDialogOpen &&
      !showWelcomeBackDialog &&
      welcomeBackChoice !== 'restart' &&
      llmClient?.isInitialized?.()
    ) {
      handleFinalSubmit(initialPrompt);
      initialPromptSubmitted.current = true;
    }
  }, [
    initialPrompt,
    isConfigInitialized,
    handleFinalSubmit,
    isAuthenticating,
    isAuthDialogOpen,
    isThemeDialogOpen,
    isEditorDialogOpen,
    showWelcomeBackDialog,
    welcomeBackChoice,
    llmClient,
  ]);

  // Generate prompt suggestions when streaming completes. Enabled by default:
  // `mergeSettings` doesn't apply the schema `default: true`, so the runtime
  // gate must treat an unset value as enabled. Only an explicit `false` opts out.
  const followupSuggestionsEnabled =
    settings.merged.ui?.enableFollowupSuggestions !== false;

  useEffect(() => {
    // Clear suggestion when feature is disabled at runtime
    if (!followupSuggestionsEnabled) {
      suggestionAbortRef.current?.abort();
      setPromptSuggestion(null);
      if (speculationRef.current.status === 'running') {
        abortSpeculation(speculationRef.current).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }
    }

    // Clear suggestion and abort pending generation/speculation when a new turn starts
    if (
      prevStreamingStateRef.current === StreamingState.Idle &&
      streamingState === StreamingState.Responding
    ) {
      suggestionAbortRef.current?.abort();
      setPromptSuggestion(null);
      if (speculationRef.current.status !== 'idle') {
        abortSpeculation(speculationRef.current).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }
    }

    // Only trigger when transitioning from Responding to Idle (and enabled)
    // Skip when dialogs are active, in plan mode, elicitation pending, or last response was error
    if (
      followupSuggestionsEnabled &&
      config.isInteractive() &&
      !config.getSdkMode() &&
      prevStreamingStateRef.current === StreamingState.Responding &&
      streamingState === StreamingState.Idle &&
      // Check both committed history and pending items for errors
      // (API errors go to pendingLlmHistoryItems, not historyManager.history)
      historyManager.history[historyManager.history.length - 1]?.type !==
        'error' &&
      !pendingLlmHistoryItems.some((item) => item.type === 'error') &&
      !shellConfirmationRequest &&
      !confirmationRequest &&
      !isPermissionsDialogOpen &&
      settingInputRequests.length === 0 &&
      config.getApprovalMode() !== ApprovalMode.PLAN
    ) {
      const ac = new AbortController();
      suggestionAbortRef.current = ac;

      const generate = async () => {
        const mods = getInteractiveModSession(config);
        if (mods) await mods.ready;
        ac.signal.throwIfAborted();
        // Only clone the tail — full structuredClone of a large resumed session
        // causes transient heap peaks that trigger OOM (#4624).
        const conversationHistory = llmClient.getHistoryTail(40, true);
        return generatePromptSuggestion(
          config,
          conversationHistory,
          ac.signal,
          {
            // On by default: the schema declares `default: true`, but
            // `mergeSettings` doesn't apply schema defaults, so an unset value is
            // `undefined` and a `=== true` gate left the cache-aware fork as dead
            // code unless the flag was explicitly set (#9230). Only an explicit
            // `false` opts out of cache sharing. This flag does not inherit the
            // follow-up suggestion runtime gate.
            enableCacheSharing:
              settings.merged.ui?.enableCacheSharing !== false,
          },
        );
      };
      void generate()
        .then((result) => {
          if (ac.signal.aborted) return;
          if (result.suggestion) {
            setPromptSuggestion(result.suggestion);
            // Start speculation if enabled (runs in background)
            if (
              settings.merged.ui?.enableSpeculation &&
              !config.hasWorkflowModeContext()
            ) {
              startSpeculation(config, result.suggestion, ac.signal)
                .then((state) => {
                  if (ac.signal.aborted || config.hasWorkflowModeContext()) {
                    void abortSpeculation(state).catch(() => {});
                    return;
                  }
                  speculationRef.current = state;
                })
                .catch(() => {
                  // Speculation failure is non-blocking
                });
            }
          } else if (result.filterReason) {
            // Log suppressed suggestion for analytics
            logPromptSuggestion(
              config,
              new PromptSuggestionEvent({
                outcome: 'suppressed',
                reason: result.filterReason,
              }),
            );
          }
        })
        .catch(() => {
          // Silently degrade — don't disrupt the user experience
        });
    }

    // Only update prev ref when streamingState actually changes, so that
    // dialog-dependency re-runs don't cause us to miss a Responding→Idle transition.
    if (prevStreamingStateRef.current !== streamingState) {
      prevStreamingStateRef.current = streamingState;
    }

    return () => {
      suggestionAbortRef.current?.abort();
      // Cleanup speculation on unmount (#21)
      if (speculationRef.current.status !== 'idle') {
        abortSpeculation(speculationRef.current).catch(() => {});
        speculationRef.current = IDLE_SPECULATION;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- guards may change independently
  }, [
    streamingState,
    followupSuggestionsEnabled,
    shellConfirmationRequest,
    confirmationRequest,
    isPermissionsDialogOpen,
    settingInputRequests,
  ]);

  // Abort speculation when promptSuggestion is cleared (new turn or feature toggle).
  // promptSuggestion is only cleared when the model responds or the feature is disabled;
  // user typing/paste no longer dismisses it — the AbortController in InputPrompt handles
  // that path, so this effect only fires on state changes from non-user-input sources.
  useEffect(() => {
    if (!promptSuggestion && speculationRef.current.status !== 'idle') {
      abortSpeculation(speculationRef.current).catch(() => {});
      speculationRef.current = IDLE_SPECULATION;
    }
  }, [promptSuggestion]);

  const [idePromptAnswered, setIdePromptAnswered] = useState(false);
  const [currentIDE, setCurrentIDE] = useState<IdeInfo | null>(null);
  const [startupIdeConnectionStatus, setStartupIdeConnectionStatus] =
    useState<StartupIdeConnectionStatus>({ state: 'idle' });

  useEffect(() => {
    if (config.getShellExecutionSandbox?.()) return;
    const getIde = async () => {
      const ideClient = await IdeClient.getInstance();
      const currentIde = ideClient.getCurrentIde();
      setCurrentIDE(currentIde || null);
    };
    getIde();
  }, [config]);
  const shouldShowIdePrompt = Boolean(
    !config.getShellExecutionSandbox?.() &&
      currentIDE &&
      !config.getIdeMode() &&
      !settings.merged.ide?.hasSeenNudge &&
      !idePromptAnswered,
  );

  // Command migration nudge
  const {
    showMigrationNudge: shouldShowCommandMigrationNudge,
    tomlFiles: commandMigrationTomlFiles,
    setShowMigrationNudge: setShowCommandMigrationNudge,
  } = useCommandMigration(settings, config.storage);

  const [showToolDescriptions, setShowToolDescriptions] =
    useState<boolean>(false);

  const configuredRenderMode = settings.merged.ui?.renderMode;
  const [renderMode, setRenderMode] = useState<RenderMode>(
    configuredRenderMode === 'raw' ? 'raw' : 'render',
  );
  const renderModeConfigMountedRef = useRef(false);
  useEffect(() => {
    if (!renderModeConfigMountedRef.current) {
      renderModeConfigMountedRef.current = true;
      return;
    }

    setRenderMode(configuredRenderMode === 'raw' ? 'raw' : 'render');
  }, [configuredRenderMode]);
  const renderModeMountedRef = useRef(false);
  useEffect(() => {
    if (!renderModeMountedRef.current) {
      renderModeMountedRef.current = true;
      return;
    }

    refreshStatic();
  }, [renderMode, refreshStatic]);
  const [ctrlCPressedOnce, setCtrlCPressedOnce] = useState(false);
  const ctrlCTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [ctrlDPressedOnce, setCtrlDPressedOnce] = useState(false);
  const ctrlDTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [escapePressedOnce, setEscapePressedOnce] = useState(false);
  const escapeTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Mirror of the context-menu open state: the provider wraps the app below
  // this component's own always-active keypress handler, so the handler
  // cannot call useContextMenu() — the provider reports changes here instead.
  const contextMenuOpenRef = useRef(false);
  const handleContextMenuChange = useCallback((open: boolean) => {
    contextMenuOpenRef.current = open;
  }, []);
  const dialogsVisibleRef = useRef(false);
  const [isRewindSelectorOpen, setIsRewindSelectorOpen] = useState(false);
  const [rewindEscPending, setRewindEscPending] = useState(false);
  const [constrainHeight, setConstrainHeight] = useState<boolean>(true);
  const [ideContextState, setIdeContextState] = useState<
    IdeContext | undefined
  >();
  const [showEscapePrompt, setShowEscapePrompt] = useState(false);
  const [showIdeRestartPrompt, setShowIdeRestartPrompt] = useState(false);

  const { isFolderTrustDialogOpen, handleFolderTrustSelect, isRestarting } =
    useFolderTrust(settings, setIsTrustedFolder);
  const {
    isMcpApprovalDialogOpen,
    currentMcpApproval,
    pendingMcpApprovals,
    mcpApprovalRemaining,
    handleMcpApprovalSelect,
  } = useMcpApproval(config);
  const {
    isProjectHooksApprovalDialogOpen,
    pendingProjectHooks,
    handleProjectHooksApprovalSelect,
  } = useProjectHooksApproval(config, settings, (notice) =>
    addHistoryItem(notice, Date.now()),
  );
  const {
    needsRestart: ideNeedsRestart,
    restartReason: ideTrustRestartReason,
  } = useIdeTrustListener(!config.getShellExecutionSandbox?.());
  const {
    isFeedbackDialogOpen,
    openFeedbackDialog,
    closeFeedbackDialog,
    temporaryCloseFeedbackDialog,
    submitFeedback,
  } = useFeedbackDialog({
    config,
    settings,
    streamingState,
    history: historyManager.history,
    sessionStats,
  });
  const dialogsVisible =
    showWelcomeBackDialog ||
    shouldShowIdePrompt ||
    shouldShowCommandMigrationNudge ||
    isFolderTrustDialogOpen ||
    isMcpApprovalDialogOpen ||
    isProjectHooksApprovalDialogOpen ||
    !!shellConfirmationRequest ||
    !!confirmationRequest ||
    confirmUpdateExtensionRequests.length > 0 ||
    !!providerUpdateRequest ||
    settingInputRequests.length > 0 ||
    pluginChoiceRequests.length > 0 ||
    isThemeDialogOpen ||
    isSettingsDialogOpen ||
    isStatusLineDialogOpen ||
    isMemoryDialogOpen ||
    isModelDialogOpen ||
    isTrustDialogOpen ||
    activeArenaDialog !== null ||
    isPermissionsDialogOpen ||
    isAuthDialogOpen ||
    isAuthenticating ||
    isEditorDialogOpen ||
    showIdeRestartPrompt ||
    isSubagentCreateDialogOpen ||
    isAgentsManagerDialogOpen ||
    isSkillsManagerDialogOpen ||
    isMcpDialogOpen ||
    isHooksDialogOpen ||
    isStatsDialogOpen ||
    isApprovalModeDialogOpen ||
    isEffortDialogOpen ||
    isOutputStyleDialogOpen ||
    isResumeDialogOpen ||
    isDeleteDialogOpen ||
    isHelpDialogOpen ||
    isExtensionsManagerDialogOpen ||
    isRewindSelectorOpen ||
    isDiffDialogOpen ||
    isSkillReviewDialogOpen ||
    bgTasksDialogOpen ||
    showWorktreeExitDialog ||
    !!(settings.corruptedPath && !settings.corruptionDialogDismissed);
  dialogsVisibleRef.current = dialogsVisible;

  const { height: controlsHeight } = useBoxMetrics(mainControlsRef);

  const isModWorking = streamingState !== StreamingState.Idle;
  useEffect(() => {
    getInteractiveModSession(config)?.setRenderInput(
      modBandInput({
        columns: terminalWidth,
        rows: terminalHeight,
        isFullscreen: useTerminalBuffer,
        hasSurvey: isFeedbackDialogOpen,
        isWorking: isModWorking,
      }),
    );
  }, [
    config,
    terminalWidth,
    terminalHeight,
    useTerminalBuffer,
    isFeedbackDialogOpen,
    isModWorking,
  ]);

  // agentViewState is declared earlier (before handleFinalSubmit) so it
  // is available for input routing. Referenced here for layout computation.
  const tabBarHeight = agentViewState.agents.size > 0 ? 1 : 0;
  // `STATIC_EXTRA_HEIGHT` + `MAIN_CONTENT_HEIGHT_RESERVATION` only cap how tall an
  // *inline* streaming/pending message may grow before it commits to <Static>;
  // they do NOT reserve blank rows under the composer. In legacy mode completed
  // history lives in <Static> (terminal scrollback) and the composer flows to
  // the very bottom of the output. VP mode owns the whole viewport in the React
  // tree, so to match that bottom spacing the composer must reach the bottom
  // too — reserve nothing. (controlsHeight is measured one frame late, so a
  // composer that grows can briefly overshoot by a row before the re-measure
  // corrects, the same way legacy mode lets the terminal scroll on growth.)
  const mainContentHeightReservation = useTerminalBuffer
    ? 0
    : STATIC_EXTRA_HEIGHT + MAIN_CONTENT_HEIGHT_RESERVATION;
  const availableTerminalHeight = Math.max(
    0,
    terminalHeight -
      controlsHeight -
      mainContentHeightReservation -
      tabBarHeight,
  );
  // Expose to useLlmStream (called earlier) for rendered-height-aware commit.
  availableTerminalHeightRef.current = availableTerminalHeight;
  terminalWidthRef.current = terminalWidth;

  config.setShellExecutionConfig({
    terminalWidth: Math.floor(terminalWidth * SHELL_WIDTH_FRACTION),
    terminalHeight: Math.max(
      Math.floor(availableTerminalHeight - SHELL_HEIGHT_PADDING),
      1,
    ),
    pager: settings.merged.tools?.shell?.pager,
    showColor: settings.merged.tools?.shell?.showColor,
  });
  useEffect(() => {
    if (activePtyId) {
      ShellExecutionService.resizePty(
        activePtyId,
        Math.floor(terminalWidth * SHELL_WIDTH_FRACTION),
        Math.max(Math.floor(availableTerminalHeight - SHELL_HEIGHT_PADDING), 1),
      );
    }
  }, [terminalWidth, availableTerminalHeight, activePtyId]);

  // Resize no longer repaints static history (#8004). The old settle →
  // refreshStatic path wrote clearTerminal (destroying scrollback) and remounted
  // <Static>, re-emitting all history in 50-item chunks — a scroll storm when
  // the terminal's resize animation exceeded the debounce window (e.g. Ghostty
  // panel toggle). Ink's dynamic region already re-renders on width changes via
  // useTerminalSize; modern terminals reflow scrollback natively.

  // Repaint after the process resumes from OS sleep / suspend (lid close,
  // display sleep, Ctrl+Z → fg).  The terminal's screen buffer is stale but
  // Ink's frame-diff state still reflects the pre-sleep output, so the next
  // render strands border characters on screen.
  useWakeRepaint(wakeRepaint);

  useEffect(() => {
    if (ideNeedsRestart) {
      // IDE trust changed, force a restart.
      setShowIdeRestartPrompt(true);
    }
  }, [ideNeedsRestart]);

  useEffect(() => {
    const unsubscribe = ideContextStore.subscribe(setIdeContextState);
    setIdeContextState(ideContextStore.get());
    return unsubscribe;
  }, []);

  useEffect(() => {
    const listener = (status: StartupIdeConnectionStatus) => {
      setStartupIdeConnectionStatus(status);
    };
    appEvents.on(AppEvent.StartupIdeConnectionStatusChanged, listener);
    return () => {
      appEvents.off(AppEvent.StartupIdeConnectionStatusChanged, listener);
    };
  }, []);

  const handleEscapePromptChange = useCallback((showPrompt: boolean) => {
    setShowEscapePrompt(showPrompt);
  }, []);

  // --- Rewind selector callbacks ---
  // IDE guard here is NOT redundant with the keyboard handler guard (line ~2375):
  // /rewind calls openRewindSelector directly, bypassing the keyboard handler.
  const openRewindSelector = useCallback(
    (origin?: 'slash-command') => {
      if (
        streamingState !== StreamingState.Idle &&
        !(
          origin === 'slash-command' &&
          streamingState === StreamingState.Responding
        )
      )
        return;
      if (dialogsVisibleRef.current) return;
      if (config.getIdeMode()) {
        historyManager.addItem(
          {
            type: 'info',
            text: 'Rewind is disabled in IDE mode.',
          },
          Date.now(),
        );
        return;
      }
      const hasRewindableTurns =
        historyManager.history.some(isRewindableUserTurn);
      if (!hasRewindableTurns) return;
      setIsRewindSelectorOpen(true);
    },
    [streamingState, config, historyManager],
  );
  openRewindSelectorRef.current = openRewindSelector;

  const closeRewindSelector = useCallback(() => {
    setIsRewindSelectorOpen(false);
  }, []);

  const handleRewindConfirm = useCallback(
    async (userItem: HistoryItem, option: RestoreOption) => {
      const snapshot = historyManager.history;
      const sessionId = config.getSessionId();
      let loaded: HistoryItem[] | undefined;
      let noticeId: number | undefined;
      const isCurrent = () => {
        const current = historyRef.current;
        return (
          config.getSessionId() === sessionId &&
          isIdleRef.current &&
          (current === snapshot ||
            (loaded !== undefined &&
              (current === loaded ||
                (current.length === loaded.length + 1 &&
                  current.at(-1)?.id === noticeId &&
                  loaded.every((item, index) => item === current[index])))))
        );
      };
      try {
        const outcome = await rewindSession(
          config,
          snapshot,
          userItem,
          option,
          (truncatedUi, draft) => {
            clearPendingStateRef.current();
            loaded = truncatedUi;
            loadHistoryWithLatchReconciliation(truncatedUi);
            refreshStatic();
            if (draft) {
              restoredSubmissionRef.current = null;
              submittedPromptProvenanceUnavailableRef.current = true;
              humanInputProvenanceUnavailableRef.current = true;
              buffer.setText(draft);
            }
            noticeId = historyManager.addItem(
              {
                type: 'info',
                text: t(
                  'Conversation rewound. Edit your prompt and press Enter to continue.',
                ),
              },
              Date.now(),
            );
          },
          isCurrent,
        );
        if (!outcome.stale && isCurrent())
          for (const message of outcome.messages)
            historyManager.addItem(message, Date.now());
      } catch (error) {
        if (!isCurrent()) return;
        historyManager.addItem(
          {
            type: 'error',
            text: t('Rewind failed: {{error}}', {
              error: error instanceof Error ? error.message : String(error),
            }),
          },
          Date.now(),
        );
      } finally {
        setIsRewindSelectorOpen(false);
      }
    },
    [
      config,
      historyManager,
      loadHistoryWithLatchReconciliation,
      refreshStatic,
      buffer,
    ],
  );

  const handleDoubleEscRewind = useDoublePress(openRewindSelector, (pending) =>
    setRewindEscPending(pending),
  );

  const handleIdePromptComplete = useCallback(
    (result: IdeIntegrationNudgeResult) => {
      if (result.userSelection === 'yes') {
        // Check whether the extension has been pre-installed
        if (result.isExtensionPreInstalled) {
          handleSlashCommand('/ide enable');
        } else {
          handleSlashCommand('/ide install');
        }
        settings.setValue(SettingScope.User, 'ide.hasSeenNudge', true);
      } else if (result.userSelection === 'dismiss') {
        settings.setValue(SettingScope.User, 'ide.hasSeenNudge', true);
      }
      setIdePromptAnswered(true);
    },
    [handleSlashCommand, settings],
  );

  const handleCommandMigrationComplete = useCallback(
    async (result: CommandMigrationNudgeResult) => {
      setShowCommandMigrationNudge(false);

      if (result.userSelection === 'yes') {
        // Perform migration for both workspace and user levels
        try {
          const results = [];

          // Migrate workspace commands
          const workspaceCommandsDir = config.storage.getProjectCommandsDir();
          const workspaceResult = await migrateTomlCommands({
            commandDir: workspaceCommandsDir,
            createBackup: true,
            deleteOriginal: false,
          });
          if (
            workspaceResult.convertedFiles.length > 0 ||
            workspaceResult.failedFiles.length > 0
          ) {
            results.push({ level: 'workspace', result: workspaceResult });
          }

          // Migrate user commands
          const userCommandsDir = Storage.getUserCommandsDir();
          const userResult = await migrateTomlCommands({
            commandDir: userCommandsDir,
            createBackup: true,
            deleteOriginal: false,
          });
          if (
            userResult.convertedFiles.length > 0 ||
            userResult.failedFiles.length > 0
          ) {
            results.push({ level: 'user', result: userResult });
          }

          // Report results
          for (const { level, result: migrationResult } of results) {
            if (
              migrationResult.success &&
              migrationResult.convertedFiles.length > 0
            ) {
              historyManager.addItem(
                {
                  type: MessageType.INFO,
                  text: `[${level}] Successfully migrated ${migrationResult.convertedFiles.length} command file${migrationResult.convertedFiles.length > 1 ? 's' : ''} to Markdown format. Original files backed up as .toml.backup`,
                },
                Date.now(),
              );
            }

            if (migrationResult.failedFiles.length > 0) {
              historyManager.addItem(
                {
                  type: MessageType.ERROR,
                  text: `[${level}] Failed to migrate ${migrationResult.failedFiles.length} file${migrationResult.failedFiles.length > 1 ? 's' : ''}:\n${migrationResult.failedFiles.map((f) => `  • ${f.file}: ${f.error}`).join('\n')}`,
                },
                Date.now(),
              );
            }
          }

          if (results.length === 0) {
            historyManager.addItem(
              {
                type: MessageType.INFO,
                text: 'No TOML files found to migrate.',
              },
              Date.now(),
            );
          }
        } catch (error) {
          historyManager.addItem(
            {
              type: MessageType.ERROR,
              text: `✗ Migration failed: ${getErrorMessage(error)}`,
            },
            Date.now(),
          );
        }
      }
    },
    [historyManager, setShowCommandMigrationNudge, config.storage],
  );

  const responseCandidateTokens = getResponseCandidateTokens(
    pendingLlmHistoryItems,
  );

  const {
    elapsedTime,
    currentLoadingPhrase,
    taskStartTokens,
    taskStartStreamingChars,
  } = useLoadingIndicator(
    streamingState,
    responseCandidateTokens,
    streamingResponseLengthRef.current,
    hasExecutingTool,
  );

  const loadingPhrase = shouldShowBtwTip({
    tipHistory,
    elapsedTime,
    streamingState,
  })
    ? t(
        'Tip: Use /btw to ask a quick side question without interrupting the current work',
      )
    : currentLoadingPhrase;

  const backgroundApprovals = useMemo(
    () => getPendingBackgroundApprovals(bgTaskEntries),
    [bgTaskEntries],
  );
  useAttentionNotifications({
    isFocused,
    streamingState,
    elapsedTime,
    settings,
    config,
    terminal,
    pendingToolCalls,
    backgroundApprovals,
  });

  // Program status (OSC 7501) for terminal tabs and agent inboxes
  useProgramStatus({
    streamingState,
    pendingToolCalls,
    history: historyManager.history,
    pendingHistoryItems,
    turnCancelledRef,
    authPending: isAuthDialogOpen || isAuthenticating,
    shellConfirmationPending: !!shellConfirmationRequest,
    startupApprovalPending:
      isFolderTrustDialogOpen ||
      isMcpApprovalDialogOpen ||
      isProjectHooksApprovalDialogOpen,
  });

  // P-notif: terminal-bell when a workflow run finishes (completed / failed),
  // so a long run ending is noticed without watching the /workflows dialog.
  // User-initiated cancels are intentionally not notified (the registry omits
  // them). Separate from the dialog's status-change subscription.
  const workflowBellEnabled =
    (settings.merged.general?.terminalBell as boolean) ?? true;
  useEffect(() => {
    const registry = config.getWorkflowRunRegistry?.();
    // Optional call: production always has `setNotificationCallback`, but
    // partial registry mocks in CLI tests may omit it — no-op rather than throw.
    if (!registry?.setNotificationCallback) return;
    registry.setNotificationCallback((entry) => {
      const name = entry.meta?.name ?? entry.runId;
      const verb = entry.status === 'failed' ? 'failed' : 'completed';
      sendNotification(
        { message: `Workflow '${name}' ${verb}`, title: 'Qwen Code' },
        terminal,
        workflowBellEnabled,
      );
    });
    return () => registry.setNotificationCallback(undefined);
  }, [config, terminal, workflowBellEnabled]);

  // Dialog close functionality
  const { closeAnyOpenDialog } = useDialogClose({
    isThemeDialogOpen,
    handleThemeSelect,
    isApprovalModeDialogOpen,
    handleApprovalModeSelect,
    isEffortDialogOpen,
    handleEffortSelect,
    isOutputStyleDialogOpen,
    handleOutputStyleSelect,
    isAuthDialogOpen,
    closeAuthDialog,
    pendingAuthType,
    isEditorDialogOpen,
    exitEditorDialog,
    isSettingsDialogOpen,
    closeSettingsDialog,
    isStatusLineDialogOpen,
    closeStatusLineDialog,
    isMemoryDialogOpen,
    closeMemoryDialog,
    activeArenaDialog,
    closeArenaDialog,
    isFolderTrustDialogOpen,
    showWelcomeBackDialog,
    handleWelcomeBackClose,
    isHelpDialogOpen,
    closeHelpDialog,
    isSkillReviewDialogOpen,
    dismissSkillReviewDialog,
    isBackgroundTasksDialogOpen: bgTasksDialogOpen,
    closeBackgroundTasksDialog: closeBgTasksDialog,
    isDiffDialogOpen,
    closeDiffDialog,
    isStatsDialogOpen,
    closeStatsDialog,
    showWorktreeExitDialog,
    closeWorktreeExitDialog: () => setShowWorktreeExitDialog(false),
  });

  const handleExit = useCallback(
    (
      pressedOnce: boolean,
      setPressedOnce: (value: boolean) => void,
      timerRef: React.MutableRefObject<NodeJS.Timeout | null>,
    ) => {
      // Fast double-press: Direct quit (preserve user habit) — unless the
      // session is inside an active worktree, in which case intercept and
      // show WorktreeExitDialog so the user explicitly decides keep vs
      // remove before the process exits.
      if (pressedOnce) {
        if (timerRef.current) {
          clearTimeout(timerRef.current);
        }
        if (activeWorktree) {
          setShowWorktreeExitDialog(true);
          setPressedOnce(false);
          return;
        }
        // Exit directly
        handleSlashCommand('/quit');
        return;
      }

      // First press: Prioritize cleanup tasks

      // 1. Close other dialogs (highest priority)
      /**
       * For AuthDialog it is required to complete the authentication process,
       * otherwise user cannot proceed to the next step.
       * So a quit on AuthDialog should go with normal two press quit.
       */
      if (isAuthDialogOpen) {
        setPressedOnce(true);
        timerRef.current = setTimeout(() => {
          setPressedOnce(false);
        }, CTRL_EXIT_PROMPT_DURATION_MS);
        return;
      }

      // 2. Close other dialogs (highest priority)
      if (closeAnyOpenDialog()) {
        return; // Dialog closed, end processing
      }

      // 3. Cancel in-flight btw side-question
      if (
        btwItem &&
        (btwItem.btw.isPending || btwItem.btw.ownRequestPending) &&
        !dialogsVisibleRef.current
      ) {
        cancelBtw();
        return; // Btw cancelled, end processing
      }

      // 4. Cancel ongoing requests
      if (
        streamingState === StreamingState.Responding &&
        !isCommandCancellationBlocked()
      ) {
        cancelOngoingRequest?.();
        return; // Request cancelled, end processing
      }
      if (
        streamingState === StreamingState.Idle &&
        submissionInFlightRef.current &&
        cancelOngoingRequest?.()
      ) {
        return;
      }

      // 5. Clear input buffer (if has content)
      if (buffer.text.length > 0) {
        buffer.setText('');
        return; // Input cleared, end processing
      }

      // All cleanup tasks completed, set flag for double-press to quit
      setPressedOnce(true);
      timerRef.current = setTimeout(() => {
        setPressedOnce(false);
      }, CTRL_EXIT_PROMPT_DURATION_MS);
    },
    [
      isAuthDialogOpen,
      handleSlashCommand,
      closeAnyOpenDialog,
      btwItem,
      cancelBtw,
      streamingState,
      cancelOngoingRequest,
      isCommandCancellationBlocked,
      buffer,
      activeWorktree,
    ],
  );

  const handleGlobalKeypress = useCallback(
    (key: Key) => {
      // Debug log keystrokes if enabled
      if (settings.merged.general?.debugKeystrokeLogging) {
        debugLogger.debug('[DEBUG] Keystroke:', JSON.stringify(key));
      }

      // Ctrl+O / Alt+T: toggle inline expansion of thinking blocks.
      if (keyMatchers[Command.TOGGLE_THINKING_EXPANDED](key)) {
        setThoughtExpanded((prev) => !prev);
        refreshStatic();
        return;
      }

      if (
        isCommandCommitting() &&
        (keyMatchers[Command.QUIT](key) ||
          keyMatchers[Command.EXIT](key) ||
          keyMatchers[Command.ESCAPE](key))
      ) {
        return;
      }

      if (
        (shellConfirmationRequest || confirmationRequest) &&
        (keyMatchers[Command.TOGGLE_TOOL_DESCRIPTIONS](key) ||
          keyMatchers[Command.TOGGLE_IDE_CONTEXT_DETAIL](key))
      ) {
        return;
      }

      if (keyMatchers[Command.QUIT](key)) {
        if (isAuthenticating) {
          return;
        }

        // On first press: set flag, start timer, and call handleExit for cleanup
        // On second press (within timeout): handleExit sees flag and does fast quit
        if (!ctrlCPressedOnce) {
          setCtrlCPressedOnce(true);
          ctrlCTimerRef.current = setTimeout(() => {
            setCtrlCPressedOnce(false);
            ctrlCTimerRef.current = null;
          }, CTRL_EXIT_PROMPT_DURATION_MS);
        }

        handleExit(ctrlCPressedOnce, setCtrlCPressedOnce, ctrlCTimerRef);
        return;
      } else if (keyMatchers[Command.EXIT](key)) {
        // Cancel in-flight btw even when buffer has text (Ctrl+D)
        if (
          btwItem &&
          (btwItem.btw.isPending || btwItem.btw.ownRequestPending) &&
          !dialogsVisibleRef.current
        ) {
          cancelBtw();
          return;
        }
        if (buffer.text.length > 0) {
          return;
        }
        handleExit(ctrlDPressedOnce, setCtrlDPressedOnce, ctrlDTimerRef);
        return;
      } else if (keyMatchers[Command.ESCAPE](key)) {
        // While the context menu is open its overlay owns Esc (closing the
        // menu); the global branches below must not also fire on the same
        // key — cancelling the stream, arming double-Esc, or cancelling btw.
        if (contextMenuOpenRef.current) {
          return;
        }
        // Vim may have consumed this same broadcast before this subscriber.
        // Pending-state cancellation must not also arm or clear the draft.
        if (vimOwnsEscape(key)) {
          return;
        }

        // Dismiss or cancel btw side-question on Escape,
        // but only when btw is actually visible (not hidden behind a dialog).
        if (btwItem && !dialogsVisibleRef.current) {
          cancelBtw();
          return;
        }

        if (embeddedShellFocused || dialogsVisibleRef.current) {
          return;
        }

        // If input has content, use double-press to clear
        if (buffer.text.length > 0) {
          if (escapePressedOnce) {
            // Second press: clear input, keep the flag to allow immediate cancel
            buffer.setText('');
            return;
          }
          // First press: set flag and show prompt
          setEscapePressedOnce(true);
          escapeTimerRef.current = setTimeout(() => {
            setEscapePressedOnce(false);
            escapeTimerRef.current = null;
          }, CTRL_EXIT_PROMPT_DURATION_MS);
          return;
        }

        const isResponding = streamingState === StreamingState.Responding;
        const requestCancelled =
          (isResponding ||
            (streamingState === StreamingState.Idle &&
              submissionInFlightRef.current)) &&
          cancelOngoingRequest?.();
        const commandCancelled = cancelSlashCommand();
        if (isResponding || requestCancelled || commandCancelled) {
          if (escapeTimerRef.current) {
            clearTimeout(escapeTimerRef.current);
            escapeTimerRef.current = null;
          }
          setEscapePressedOnce(false);
          return;
        }

        // Input is empty and idle — double-ESC opens rewind selector
        if (streamingState === StreamingState.Idle && !config.getIdeMode()) {
          if (escapeTimerRef.current) {
            clearTimeout(escapeTimerRef.current);
            escapeTimerRef.current = null;
          }
          setEscapePressedOnce(false);
          handleDoubleEscRewind();
          return;
        }

        // No action available, reset the flag
        if (escapeTimerRef.current) {
          clearTimeout(escapeTimerRef.current);
          escapeTimerRef.current = null;
        }
        setEscapePressedOnce(false);
        return;
      }

      // Note: Ctrl+C/D btw cancellation is handled inside handleExit
      // (step 3), not here, because Command.QUIT/EXIT match first.

      let enteringConstrainHeightMode = false;
      if (!constrainHeight) {
        enteringConstrainHeightMode = true;
        setConstrainHeight(true);
      }

      if (handleRenderModeToggleKey(key, setRenderMode)) {
        return;
      } else if (keyMatchers[Command.TOGGLE_TOOL_DESCRIPTIONS](key)) {
        const newValue = !showToolDescriptions;
        setShowToolDescriptions(newValue);

        const mcpServers = config.getMcpServers();
        if (Object.keys(mcpServers || {}).length > 0) {
          handleSlashCommand(newValue ? '/mcp desc' : '/mcp nodesc');
        }
      } else if (
        keyMatchers[Command.TOGGLE_IDE_CONTEXT_DETAIL](key) &&
        config.getIdeMode() &&
        ideContextState
      ) {
        handleSlashCommand('/ide status');
      } else if (
        keyMatchers[Command.SHOW_MORE_LINES](key) &&
        buffer.text.length === 0 &&
        !enteringConstrainHeightMode
      ) {
        setConstrainHeight(false);
      } else if (keyMatchers[Command.TOGGLE_SHELL_INPUT_FOCUS](key)) {
        if (activePtyId || embeddedShellFocused) {
          setEmbeddedShellFocused((prev) => !prev);
        }
      } else if (keyMatchers[Command.PROMOTE_SHELL_TO_BACKGROUND](key)) {
        // Ctrl+B: promote a running foreground shell command to a
        // background task (#3831). The child keeps running, the
        // agent's turn unblocks, and the shell becomes a regular
        // BackgroundShellEntry visible in `/tasks` + the dialog and
        // stoppable via `task_stop`.
        //
        // Read from the ref (NOT the destructured `pendingToolCalls`)
        // so we don't have to put `pendingToolCalls` in the deps
        // array — that would re-bind the keypress handler on every
        // tool-call status update, which is noisy.
        //
        // No-op when no foreground shell is currently executing OR
        // the executing tool call is non-shell (no
        // `promoteAbortController` projected). Falling through in
        // the no-op case is intentional: while the agent is idle the
        // input layer's own Ctrl+B handler (cursor-left in the
        // prompt) should still fire as before.
        //
        // Broadcast caveat: `KeypressContext.broadcast()` has no
        // consumed-flag mechanism today, so even after we `return`
        // here the same Ctrl+B keypress is also dispatched to other
        // useKeypress consumers (text buffer cursor-left,
        // DebugProfiler, etc.). Visible side effect during a
        // successful promote: the input cursor will move one
        // character left if the prompt has focus. Cosmetic; tracked
        // for a follow-up that introduces a `consumed` return value
        // on KeypressHandler so global handlers can swallow keys.
        const promotableShells = pendingToolCallsRef.current.filter(
          (
            tc,
          ): tc is TrackedExecutingToolCall & {
            promoteAbortController: AbortController;
          } =>
            tc.status === 'executing' &&
            // Defense-in-depth: also gate on the tool name. Today only
            // the shell tool's invocation wires `promoteAbortController`,
            // but a future copy-paste / type-confusion that adds the
            // property to a non-shell tool would otherwise let Ctrl+B
            // mistakenly fire `abort({kind:'background'})` on a tool
            // whose service has no promote-handoff handler.
            tc.request.name === ToolNames.SHELL &&
            tc.promoteAbortController !== undefined,
        );
        if (promotableShells.length === 1) {
          const executingShell = promotableShells[0];
          debugLogger.debug(
            `Ctrl+B promote: matched executing shell tool call ${executingShell.request.callId}`,
          );
          executingShell.promoteAbortController.abort({
            kind: 'background',
          });
          return;
        }
        debugLogger.debug(
          `Ctrl+B promote: expected exactly one executing shell tool call; falling through ` +
            `(streamingState=${streamingState}, ` +
            `pendingToolCalls=${pendingToolCallsRef.current.length}, ` +
            `promotableShells=${promotableShells.length})`,
        );
      }
    },
    [
      constrainHeight,
      setConstrainHeight,
      showToolDescriptions,
      setShowToolDescriptions,
      config,
      ideContextState,
      handleExit,
      isCommandCommitting,
      shellConfirmationRequest,
      confirmationRequest,
      ctrlCPressedOnce,
      setCtrlCPressedOnce,
      ctrlCTimerRef,
      ctrlDPressedOnce,
      setCtrlDPressedOnce,
      ctrlDTimerRef,
      escapePressedOnce,
      setEscapePressedOnce,
      escapeTimerRef,
      streamingState,
      cancelOngoingRequest,
      cancelSlashCommand,
      buffer,
      handleSlashCommand,
      activePtyId,
      embeddedShellFocused,
      btwItem,
      cancelBtw,
      // `settings` is a stable LoadedSettings instance (not recreated on render).
      // ESLint requires it here because the callback calls settings.setValue().
      // debugKeystrokeLogging is read at call time, so no stale closure risk.
      settings,
      isAuthenticating,
      setRenderMode,
      refreshStatic,
      handleDoubleEscRewind,
      vimOwnsEscape,
      setThoughtExpanded,
    ],
  );

  useKeypress(handleGlobalKeypress, { isActive: true });

  // Update terminal title with the session name, or a fallback derived
  // from CLI_TITLE, the project folder, or the app default.
  // showStatusInTitle gates whether dynamic title updates happen at all;
  // it is kept for backward compatibility and future status-flag support.
  useEffect(() => {
    if (settings.merged.ui?.hideWindowTitle) {
      return;
    }

    if (settings.merged.ui?.showStatusInTitle === false) {
      if (lastTitleRef.current !== null) {
        lastTitleRef.current = null;
        const folderName = basename(config.getTargetDir());
        writeTerminalTitle(
          (value) => process.stdout.write(value),
          formatSessionWindowTitle(null, folderName),
        );
      }
      return;
    }

    const folderName = basename(config.getTargetDir());
    const title = formatSessionWindowTitle(
      sessionName,
      folderName,
      titleStatusPrefix(streamingState),
    );

    // Only update the title if it's different from the last value we set
    if (lastTitleRef.current !== title) {
      lastTitleRef.current = title;
      // Use process.stdout.write directly rather than Ink's proxied stdout
      // to avoid corruption of OSC escape sequences (see writeRaw comment at
      // line ~448 — Ink v6.2.3 proxies can mangle binary escape sequences).
      writeTerminalTitle((value) => process.stdout.write(value), title);
    }
    // Exit cleanup is handled by setWindowTitle() in llm.tsx → process.on('exit')
  }, [
    sessionName,
    streamingState,
    settings.merged.ui?.hideWindowTitle,
    settings.merged.ui?.showStatusInTitle,
    config,
  ]);

  useQueuedSubmissionDrain({
    config,
    isConfigInitialized,
    streamingState,
    isProcessing,
    dialogsVisible,
    pendingSubmissionCount,
    getPendingSubmissionCount,
    popNextSubmission,
    enqueueGoalTurn,
    restoreMessages,
    restorePeerMessage,
    addHistoryItem: historyManager.addItem,
    submitQuery,
    submissionInFlightRef,
    submissionSettledRevision,
    peerMessaging,
  });

  const nightly = props.version.includes('nightly');

  const uiState: UIState = useMemo(
    () => ({
      history: historyManager.history,
      historyManager,
      isThemeDialogOpen,
      themeError,
      auth: authState,
      isConfigInitialized,
      editorError,
      isEditorDialogOpen,
      debugMessage,
      quittingMessages,
      isSettingsDialogOpen,
      isStatusLineDialogOpen,
      statusLineSettingsVersion,
      statusLineConfigOverride,
      statusLinePreviewConfig,
      isMemoryDialogOpen,
      isSkillReviewDialogOpen,
      skillReviewPending,
      isModelDialogOpen,
      isFastModelMode,
      isAdvisorModelMode,
      isVoiceModelMode,
      isVisionModelMode,
      isCompactionModelMode,
      isImageModelMode,
      modelDialogPersistScope,
      isTrustDialogOpen,
      activeArenaDialog,
      isPermissionsDialogOpen,
      isApprovalModeDialogOpen,
      isEffortDialogOpen,
      isOutputStyleDialogOpen,
      outputStyleChoices,
      isResumeDialogOpen,
      resumeMatchedSessions,
      isDeleteDialogOpen,
      isHelpDialogOpen,
      activeHelpTab,
      slashCommands,
      recentSlashCommands,
      pendingSlashCommandHistoryItems,
      commandContext,
      shellConfirmationRequest,
      confirmationRequest,
      confirmUpdateExtensionRequests,
      providerUpdateRequest,
      settingInputRequests,
      pluginChoiceRequests,
      memoryFileCount,
      streamingState,
      commandCancellationBlocked,
      initError,
      pendingLlmHistoryItems,
      thought,
      shellModeActive,
      userMessages,
      buffer,
      pendingPastes,
      inputWidth,
      suggestionsWidth,
      isInputActive,
      shouldShowIdePrompt,
      shouldShowCommandMigrationNudge,
      commandMigrationTomlFiles,
      isFolderTrustDialogOpen: isFolderTrustDialogOpen ?? false,
      isMcpApprovalDialogOpen,
      currentMcpApproval,
      pendingMcpApprovals,
      mcpApprovalRemaining,
      isProjectHooksApprovalDialogOpen,
      pendingProjectHooks,
      isTrustedFolder,
      constrainHeight,
      ideContextState,
      showToolDescriptions,
      ctrlCPressedOnce,
      ctrlDPressedOnce,
      showEscapePrompt,
      isFocused,
      elapsedTime,
      currentLoadingPhrase: loadingPhrase,
      historyRemountKey,
      messageQueue,
      showAutoAcceptIndicator,
      currentModel,
      contextFileNames,
      availableTerminalHeight,
      useTerminalBuffer,
      showScrollbar,
      mainAreaWidth,
      staticAreaMaxItemHeight,
      staticExtraHeight: STATIC_EXTRA_HEIGHT,
      dialogsVisible,
      pendingHistoryItems,
      stickyTodos,
      btwItem,
      setBtwItem,
      cancelBtw,
      nightly,
      branchName,
      activeWorktree,
      showWorktreeExitDialog,
      workflowKeywordActive,
      sessionStats,
      terminalWidth,
      terminalHeight,
      mainControlsRef,
      voiceMicWarnedStatusRef,
      currentIDE,
      startupIdeConnectionStatus,
      updateInfo,
      showIdeRestartPrompt,
      ideTrustRestartReason,
      isRestarting,
      extensionsUpdateState,
      activePtyId,
      embeddedShellFocused,
      // Welcome back dialog
      showWelcomeBackDialog,
      welcomeBackInfo,
      welcomeBackChoice,
      // Subagent dialogs
      isSubagentCreateDialogOpen,
      isAgentsManagerDialogOpen,
      // Skills manager dialog (`/skills`)
      isSkillsManagerDialogOpen,
      // Extensions manager dialog
      isExtensionsManagerDialogOpen,
      // MCP dialog
      isMcpDialogOpen,
      // Hooks dialog
      isHooksDialogOpen,
      isStatsDialogOpen,
      // Feedback dialog
      isFeedbackDialogOpen,
      // Per-task token tracking
      taskStartTokens,
      taskStartStreamingChars,
      responseCandidateTokens,
      // Real-time token display
      streamingResponseLengthRef,
      isReceivingContent,
      // Session name
      sessionName,
      setSessionName,
      // Prompt suggestion
      promptSuggestion,
      abortPromptSuggestion,
      // Rewind selector
      isRewindSelectorOpen,
      rewindEscPending,
      // Diff dialog
      isDiffDialogOpen,
    }),
    [
      isThemeDialogOpen,
      themeError,
      authState,
      isConfigInitialized,
      editorError,
      isEditorDialogOpen,
      debugMessage,
      quittingMessages,
      isSettingsDialogOpen,
      isStatusLineDialogOpen,
      statusLineSettingsVersion,
      statusLineConfigOverride,
      statusLinePreviewConfig,
      isMemoryDialogOpen,
      isSkillReviewDialogOpen,
      skillReviewPending,
      isModelDialogOpen,
      isFastModelMode,
      isAdvisorModelMode,
      isVoiceModelMode,
      isVisionModelMode,
      isCompactionModelMode,
      isImageModelMode,
      modelDialogPersistScope,
      isTrustDialogOpen,
      activeArenaDialog,
      isPermissionsDialogOpen,
      isApprovalModeDialogOpen,
      isEffortDialogOpen,
      isOutputStyleDialogOpen,
      outputStyleChoices,
      isResumeDialogOpen,
      resumeMatchedSessions,
      isDeleteDialogOpen,
      isHelpDialogOpen,
      activeHelpTab,
      slashCommands,
      recentSlashCommands,
      pendingSlashCommandHistoryItems,
      commandContext,
      shellConfirmationRequest,
      confirmationRequest,
      confirmUpdateExtensionRequests,
      providerUpdateRequest,
      settingInputRequests,
      pluginChoiceRequests,
      memoryFileCount,
      streamingState,
      commandCancellationBlocked,
      initError,
      pendingLlmHistoryItems,
      thought,
      shellModeActive,
      userMessages,
      buffer,
      pendingPastes,
      inputWidth,
      suggestionsWidth,
      isInputActive,
      shouldShowIdePrompt,
      shouldShowCommandMigrationNudge,
      commandMigrationTomlFiles,
      isFolderTrustDialogOpen,
      isMcpApprovalDialogOpen,
      currentMcpApproval,
      pendingMcpApprovals,
      mcpApprovalRemaining,
      isProjectHooksApprovalDialogOpen,
      pendingProjectHooks,
      isTrustedFolder,
      constrainHeight,
      ideContextState,
      showToolDescriptions,
      ctrlCPressedOnce,
      ctrlDPressedOnce,
      showEscapePrompt,
      isFocused,
      elapsedTime,
      loadingPhrase,
      historyRemountKey,
      messageQueue,
      showAutoAcceptIndicator,
      contextFileNames,
      availableTerminalHeight,
      useTerminalBuffer,
      showScrollbar,
      mainAreaWidth,
      staticAreaMaxItemHeight,
      dialogsVisible,
      pendingHistoryItems,
      stickyTodos,
      btwItem,
      setBtwItem,
      cancelBtw,
      nightly,
      branchName,
      activeWorktree,
      showWorktreeExitDialog,
      workflowKeywordActive,
      sessionStats,
      terminalWidth,
      terminalHeight,
      mainControlsRef,
      voiceMicWarnedStatusRef,
      currentIDE,
      startupIdeConnectionStatus,
      updateInfo,
      showIdeRestartPrompt,
      ideTrustRestartReason,
      isRestarting,
      currentModel,
      extensionsUpdateState,
      activePtyId,
      historyManager,
      embeddedShellFocused,
      // Welcome back dialog
      showWelcomeBackDialog,
      welcomeBackInfo,
      welcomeBackChoice,
      // Subagent dialogs
      isSubagentCreateDialogOpen,
      isAgentsManagerDialogOpen,
      // Skills manager dialog (`/skills`)
      isSkillsManagerDialogOpen,
      // Extensions manager dialog
      isExtensionsManagerDialogOpen,
      // MCP dialog
      isMcpDialogOpen,
      // Hooks dialog
      isHooksDialogOpen,
      isStatsDialogOpen,
      // Feedback dialog
      isFeedbackDialogOpen,
      // Per-task token tracking
      taskStartTokens,
      taskStartStreamingChars,
      responseCandidateTokens,
      // Real-time token display
      streamingResponseLengthRef,
      isReceivingContent,
      // Session name
      sessionName,
      setSessionName,
      // Prompt suggestion
      promptSuggestion,
      abortPromptSuggestion,
      // Rewind selector
      isRewindSelectorOpen,
      rewindEscPending,
      // Diff dialog
      isDiffDialogOpen,
    ],
  );

  const uiActions: UIActions = useMemo(
    () => ({
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      dismissSkillReviewDialog,
      closeSkillReviewDialog,
      acceptPendingSkill,
      rejectPendingSkill,
      handleThemeSelect,
      handleThemeHighlight,
      handleApprovalModeSelect,
      handleEffortSelect,
      handleOutputStyleSelect,
      auth: authActions,
      handleEditorSelect,
      exitEditorDialog,
      closeSettingsDialog,
      closeStatusLineDialog,
      notifyStatusLineSettingsChanged,
      setStatusLinePreviewConfig,
      closeMemoryDialog,
      closeModelDialog,
      openModelDialog,
      openArenaDialog,
      closeArenaDialog,
      handleArenaModelsSelected,
      closeTrustDialog,
      closePermissionsDialog,
      setShellModeActive,
      vimHandleInput,
      handleIdePromptComplete,
      handleCommandMigrationComplete,
      handleFolderTrustSelect,
      handleMcpApprovalSelect,
      handleProjectHooksApprovalSelect,
      setConstrainHeight,
      onEscapePromptChange: handleEscapePromptChange,
      setInputPrefixWidth,
      onTabConsumerChange: setHasTabConsumer,
      refreshStatic,
      handleFinalSubmit,
      registerPromptSubmit,
      handleRetryLastPrompt: retryLastPrompt,
      handleClearScreen,
      popAllQueuedMessages,
      setPendingPastes,
      invalidateSubmittedPromptProvenance,
      // Welcome back dialog
      handleWelcomeBackSelection,
      handleWelcomeBackClose,
      // Worktree exit dialog
      handleWorktreeExit,
      // Subagent dialogs
      closeSubagentCreateDialog,
      closeAgentsManagerDialog,
      // Skills manager dialog (`/skills`)
      openSkillsManagerDialog,
      closeSkillsManagerDialog,
      reloadCommands,
      setInputBuffer: buffer.setText,
      // Extensions manager dialog
      closeExtensionsManagerDialog,
      // MCP dialog
      closeMcpDialog,
      // Hooks dialog
      openHooksDialog,
      // Hooks dialog
      closeHooksDialog,
      closeStatsDialog,
      // Resume session dialog
      openResumeDialog,
      closeResumeDialog,
      handleResume,
      // Branch (fork) session
      handleBranch,
      // Delete session dialog
      openDeleteDialog,
      closeDeleteDialog,
      handleDelete,
      handleDeleteMany,
      // Help dialog
      openHelpDialog,
      closeHelpDialog,
      setHelpTab,
      // Feedback dialog
      openFeedbackDialog,
      closeFeedbackDialog,
      temporaryCloseFeedbackDialog,
      submitFeedback,
      // Rewind selector
      openRewindSelector,
      closeRewindSelector,
      handleRewindConfirm,
      // Diff dialog
      openDiffDialog,
      closeDiffDialog,
    }),
    [
      openThemeDialog,
      openEditorDialog,
      openMemoryDialog,
      dismissSkillReviewDialog,
      closeSkillReviewDialog,
      acceptPendingSkill,
      rejectPendingSkill,
      handleThemeSelect,
      handleThemeHighlight,
      handleApprovalModeSelect,
      handleEffortSelect,
      handleOutputStyleSelect,
      authActions,
      handleEditorSelect,
      exitEditorDialog,
      closeSettingsDialog,
      closeStatusLineDialog,
      notifyStatusLineSettingsChanged,
      setStatusLinePreviewConfig,
      closeMemoryDialog,
      closeModelDialog,
      openModelDialog,
      openArenaDialog,
      closeArenaDialog,
      handleArenaModelsSelected,
      closeTrustDialog,
      closePermissionsDialog,
      setShellModeActive,
      vimHandleInput,
      handleIdePromptComplete,
      handleCommandMigrationComplete,
      handleFolderTrustSelect,
      handleMcpApprovalSelect,
      handleProjectHooksApprovalSelect,
      setConstrainHeight,
      handleEscapePromptChange,
      refreshStatic,
      handleFinalSubmit,
      registerPromptSubmit,
      retryLastPrompt,
      handleClearScreen,
      popAllQueuedMessages,
      invalidateSubmittedPromptProvenance,
      handleWelcomeBackSelection,
      handleWelcomeBackClose,
      handleWorktreeExit,
      // Subagent dialogs
      closeSubagentCreateDialog,
      closeAgentsManagerDialog,
      // Skills manager dialog (`/skills`)
      openSkillsManagerDialog,
      closeSkillsManagerDialog,
      reloadCommands,
      buffer.setText,
      // Extensions manager dialog
      closeExtensionsManagerDialog,
      // MCP dialog
      closeMcpDialog,
      // Hooks dialog
      openHooksDialog,
      // Hooks dialog
      closeHooksDialog,
      closeStatsDialog,
      // Resume session dialog
      openResumeDialog,
      closeResumeDialog,
      handleResume,
      // Branch (fork) session
      handleBranch,
      // Delete session dialog
      openDeleteDialog,
      closeDeleteDialog,
      handleDelete,
      handleDeleteMany,
      // Help dialog
      openHelpDialog,
      closeHelpDialog,
      setHelpTab,
      // Feedback dialog
      openFeedbackDialog,
      closeFeedbackDialog,
      temporaryCloseFeedbackDialog,
      submitFeedback,
      // Rewind selector
      openRewindSelector,
      closeRewindSelector,
      handleRewindConfirm,
      // Diff dialog
      openDiffDialog,
      closeDiffDialog,
    ],
  );

  const renderModeValue = useMemo(
    () => ({ renderMode, setRenderMode }),
    [renderMode, setRenderMode],
  );

  const thoughtExpandedValue = useMemo(
    () => ({
      allExpanded: thoughtExpanded,
      expandedHeadIds: expandedThoughtHeadIds,
      toggle: toggleThoughtExpanded,
    }),
    [thoughtExpanded, expandedThoughtHeadIds, toggleThoughtExpanded],
  );

  const toolDetailsExpandedValue = useMemo(
    () => ({
      expandedBatchIds: expandedToolBatchIds,
      toggleBatch: toggleToolBatch,
    }),
    [expandedToolBatchIds, toggleToolBatch],
  );

  return (
    <VirtualViewportContext.Provider value={useTerminalBuffer}>
      <UIStateContext.Provider value={uiState}>
        <UIActionsContext.Provider value={uiActions}>
          <ConfigContext.Provider value={config}>
            <AppContext.Provider
              value={{
                version: props.version,
                startupWarnings,
              }}
            >
              <ThoughtExpandedProvider value={thoughtExpandedValue}>
                <ToolDetailsExpandedProvider value={toolDetailsExpandedValue}>
                  <RenderModeProvider value={renderModeValue}>
                    <TerminalOutputProvider value={writeRaw}>
                      <ShellFocusContext.Provider value={isFocused}>
                        <ContextMenuProvider
                          onMenuChange={handleContextMenuChange}
                        >
                          <App />
                        </ContextMenuProvider>
                      </ShellFocusContext.Provider>
                    </TerminalOutputProvider>
                  </RenderModeProvider>
                </ToolDetailsExpandedProvider>
              </ThoughtExpandedProvider>
            </AppContext.Provider>
          </ConfigContext.Provider>
        </UIActionsContext.Provider>
      </UIStateContext.Provider>
    </VirtualViewportContext.Provider>
  );
};
