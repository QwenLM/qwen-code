/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, SetStateAction } from 'react';
import {
  beginPendingEffortTimelineChange,
  beginPendingModelTimelineChange,
} from './pending-timeline-change.js';
import { hasPossibleTablePreview } from '../../utils/table-preview.js';
import type { McpAppGeneratedUiInvalidation } from '../../mcpAppHostContext.js';
import type {
  DaemonClient,
  DaemonSessionContextStatus,
  DaemonSessionClient,
  DaemonSessionBtwResult,
  DaemonSessionGenerationEvent,
  CreateSessionRequest,
  DaemonForkSessionResult,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonReorderMidTurnMessagesResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptSummary,
  DaemonRewindResult,
  DaemonSessionRecapResult,
  DaemonRewindSnapshotInfo,
  DaemonSessionCancelableTaskKind,
  DaemonSessionArtifactsEnvelope,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactMutationResult,
  DaemonTranscriptStore,
  DaemonCapabilities,
  DaemonBranchSessionRequest,
  DaemonStandaloneSessionOptions,
  GoalControlRequest,
  GoalSnapshotV2,
  DaemonBranchedSession,
  DaemonSessionAttachmentReference,
  PermissionResponse,
  PromptContentBlock,
  PromptRequest,
} from '@qwen-code/sdk/daemon';
import {
  DaemonHttpError,
  parseDaemonBackgroundTurn,
  DaemonStandaloneCreationOutcomeUnknownError,
  DaemonTransportClosedError,
  STANDALONE_SESSION_OPTIONS_CAPABILITY,
  isDaemonTurnError,
  isStaleBranchPointError,
  type PromptResult,
} from '@qwen-code/sdk/daemon';
import { isDefinitelyRejectedPromptAdmission } from '../../utils/promptAdmission.js';
import { getLatestHookPromptBlockId } from '../../utils/userBlocks.js';
import { randomUUID } from '../../utils/random-uuid.js';
import {
  appendLocalPromptMessage,
  normalizePromptFiles,
  syncOptimisticPromptFiles,
} from './prompt-optimistic.js';
import {
  buildCreateSessionOverrides,
  buildStandaloneCreateOverrides,
  type DetachedCreateSessionOverrides,
} from './session-create-requests.js';
import {
  extractHttpStatus,
  getWorktreeRestoreIntegrityError,
  isInvalidClientIdError,
  isAcpChildCapacityError,
  isModelAuthRequired,
  isSessionLimitExceededError,
  isSystemOverloadedError,
} from './httpErrors.js';
import { buildWorktreeGitLockedNoticeOverride } from './worktree-lock-error.js';
import { classifyWorkflowStartError } from './workflow-start-error.js';
import { buildWorktreeRestoreIntegrityNoticeOverride } from './worktree-restore-error.js';
import { noteLocalOnlyRefusal } from './local-only-approvals.js';
import { retainTranscriptTooLarge } from './transcript-too-large.js';
import {
  cancelActiveShellCommand,
  getNextShellPromptKey,
  hasActiveShellPrompt,
} from './shell-command-cancel.js';
import {
  applyConfigOptions,
  applySessionConfigContext,
  extractStandaloneOptionsError,
  getPlanExecutionMode,
  mapProviderStatus,
  mapReasoningControls,
  mapSessionContextReasoning,
  mapSupportedCommands,
  mergeModelMetadata,
  reconcileContextUsageSnapshot,
  resolveModelContextWindow,
  resolveModelSelectionWindow,
  resolveSessionContextModelUpdate,
  resolveSwitchDisplayNameHint,
  selectGoalState,
  selectGoalStateFromRead,
  resolveSessionModelRefresh,
  applyUnavailableSessionContext,
} from './mappers.js';
import {
  formatPermissionResponseOutcome,
  hasPendingPermissionInStore,
  isConsensusPermissionPolicy,
  resolvePendingPermissionInStore,
  type AcceptedPermissionEntry,
  type AcceptedPermissionTracker,
} from './accepted-permissions.js';
import {
  beginSessionConfigMutation,
  beginSessionConfigRead,
  getSessionConfigSync,
  invalidateSessionConfigReads,
  observeSessionConfig,
  queueSessionConfigRefresh,
  type SessionConfigSyncMap,
  type SessionConfigSync,
} from './session-config-sync.js';
import {
  createCreateTracker,
  detachOutgoingSession,
  rejectIfPageHidden,
  type DetachableDaemonSession,
} from './session-event-stream.js';
import {
  daemonPromptImageToBlob,
  imageAttachmentMimeType,
  imageAttachmentName,
  normalizePromptImages,
} from './promptContent.js';
import {
  AttachmentUploadError,
  promptContentWithUploadedAttachments,
  removeUploadedAttachments,
} from './prompt-attachments.js';
import {
  clearPassiveAssistantDoneTimer,
  withActionTimeout,
  type TimerRef,
} from '../timing.js';
import { createGoalStageSessionActions } from './actions-goal-stages.js';
import { createTeamSessionActions } from './actions-team.js';
import {
  createWorkflowSaveActions,
  savedWorkflowNotice,
  startSavedWorkflow,
} from './actions-workflow.js';
import { createSwarmSessionActions } from './actions-swarm.js';
import { isTransientSessionReadError } from '../../utils/sessionErrors.js';
import {
  getPersistedClientId,
  persistStableClientId,
} from './clientLifecycle.js';
import * as dedup from './in-flight-dedup.js';
import { resolveCreatedSessionFreshPatch } from './fresh-session-state.js';
import {
  daemonClientSessionContext,
  getDaemonErrorCode,
  getStandaloneConnectionState,
  resolveActionSessionContext,
  sessionContextKey,
} from './session-context.js';
import type {
  ActivePrompt,
  AddDaemonSessionNotice,
  DaemonActivePromptState,
  DaemonConnectionState,
  DaemonNoticeOperation,
  DaemonPromptSettledEvent,
  DaemonPromptStatus,
  DaemonSessionActions,
  SendPromptOptions,
  SettledPrompt,
  PendingSessionLoad,
  SessionCreationNavigation,
  DaemonProductSessionContext,
} from './types.js';
import type { SessionAdapter } from './session-adapter.js';
import { takePastedImageAttachment } from '../../hooks/pasted-image-uploads.js';

interface RefBox<T> {
  current: T;
}

type PromptAdmission = { promptId: string; completion?: Promise<void> };

const firstPromptPreparations = new WeakMap<
  DaemonSessionClient,
  SessionCreationNavigation
>();

function isDaemonSessionDisconnectedError(error: unknown): boolean {
  return (
    error instanceof DaemonTransportClosedError ||
    (error instanceof TypeError &&
      /(?:fetch failed|failed to fetch|networkerror|load failed)/i.test(
        error.message,
      ))
  );
}

const DEFAULT_RESTORE_SERVER_TIMEOUT_MS = 60_000;
const REQUEST_HEADROOM_MS = 10_000;
const WATCHDOG_HEADROOM_MS = 15_000;
// The SDK charges a capability preflight to its generic request deadline rather
// than to the session budget, so a cold create chain spans both. Keep in sync
// with DEFAULT_FETCH_TIMEOUT_MS in sdk-typescript's DaemonClient.ts.
const CAPABILITY_PREFLIGHT_BUDGET_MS = 30_000;
const ATTACH_WATCHDOG_TIMEOUT_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function appendExtraPromptBlocks(
  content: PromptContentBlock[],
  extraBlocks: readonly PromptContentBlock[] | undefined,
): PromptContentBlock[] {
  return extraBlocks && extraBlocks.length > 0
    ? [...content, ...extraBlocks]
    : content;
}

function resolveAdvertisedServerTimeoutMs(
  capabilities: DaemonCapabilities | undefined,
): number {
  const advertised = capabilities?.limits?.sessionRestoreTimeoutMs;
  return typeof advertised === 'number' &&
    Number.isInteger(advertised) &&
    advertised > 0
    ? advertised
    : DEFAULT_RESTORE_SERVER_TIMEOUT_MS;
}

export function resolveSessionRestoreTimeouts(
  capabilities: DaemonCapabilities | undefined,
): { requestTimeoutMs: number; watchdogTimeoutMs: number | undefined } {
  const serverTimeoutMs = resolveAdvertisedServerTimeoutMs(capabilities);
  const requestTimeoutMs = serverTimeoutMs + REQUEST_HEADROOM_MS;
  const watchdogTimeoutMs = serverTimeoutMs + WATCHDOG_HEADROOM_MS;
  return {
    requestTimeoutMs:
      requestTimeoutMs > MAX_TIMER_DELAY_MS ? 0 : requestTimeoutMs,
    watchdogTimeoutMs:
      watchdogTimeoutMs > MAX_TIMER_DELAY_MS ? undefined : watchdogTimeoutMs,
  };
}

/**
 * Limit for a workspace create, which waits for the capability preflight and
 * then for the create request. The SDK sizes that request from the same
 * advertised session budget as a restore, so an action limit below the sum of
 * the two reports a timeout on a spawn the daemon is still finishing.
 */
export function resolveCreateWatchdogTimeoutMs(
  capabilities: DaemonCapabilities | undefined,
): number {
  // The SDK floors a spawn deadline at its generic request budget, so a restore
  // budget pinned below that must not shrink the create half of this chain.
  const createRequestMs = Math.max(
    resolveAdvertisedServerTimeoutMs(capabilities) + REQUEST_HEADROOM_MS,
    CAPABILITY_PREFLIGHT_BUDGET_MS,
  );
  const watchdogTimeoutMs =
    CAPABILITY_PREFLIGHT_BUDGET_MS + createRequestMs + WATCHDOG_HEADROOM_MS;
  // setTimeout treats a delay above the 32-bit ceiling as 1ms and fires at once,
  // which would report a timeout on a create that had barely started.
  return Math.min(watchdogTimeoutMs, MAX_TIMER_DELAY_MS);
}

function clearPendingLoadTimeout(load: PendingSessionLoad): void {
  if (load.timeout !== undefined) clearTimeout(load.timeout);
}

export function takePendingRestoredSession(
  load: PendingSessionLoad | undefined,
): DaemonSessionClient | undefined {
  if (!load) return undefined;
  const restored = load.restoredSession;
  load.restoredSession = undefined;
  return restored;
}

export function detachPendingRestoredSession(
  load: PendingSessionLoad | undefined,
): void {
  const restored = takePendingRestoredSession(load);
  if (!restored) return;
  void restored.detach().catch((error: unknown) => {
    console.warn(
      '[DaemonSessionActions] detach of an unconsumed worktree restore failed:',
      error,
    );
  });
}

export interface CreateDaemonSessionActionsArgs {
  store: DaemonTranscriptStore;
  sessionRef: RefBox<DaemonSessionClient | undefined>;
  getSessionAdapter?: () => SessionAdapter | undefined;
  activePromptsRef: RefBox<Map<string, ActivePrompt>>;
  settledPromptsRef: RefBox<Map<string, SettledPrompt>>;
  pendingSessionLoadRef: RefBox<PendingSessionLoad | undefined>;
  pendingSessionLoadIdRef: RefBox<number>;
  sessionConfigGeneration: SessionConfigSyncMap;
  sessionRecoveryGeneration: WeakMap<DaemonSessionClient, number>;
  heartbeatSupportedRef: RefBox<boolean>;
  manualSessionClearRef: RefBox<boolean>;
  skipNextCleanupDetachSessionRef: RefBox<DaemonSessionClient | undefined>;
  passiveAssistantDoneTimerRef: TimerRef;
  /**
   * Daemon-authoritative "a prompt is in flight" state and its owner,
   * published by the host through `setDaemonActivePrompt`.
   * `undefined` means no authority is available (a daemon without
   * `workspace_session_live_state`, or a host that never wires it) and the
   * silence-based heuristics stay in charge.
   */
  daemonActivePromptRef: RefBox<DaemonActivePromptState | undefined>;
  /**
   * Settle the current session's restored-prompt snapshot (the `hasActivePrompt`
   * flag `/load` returned). A restored prompt has no terminal handling in this
   * browser — it can only be settled by the event stream — so the
   * `setDaemonActivePrompt` backstop settles it when the daemon reports the
   * turn finished. Returns whether a restored prompt was settled.
   */
  settleRestoredActivePrompt: () => boolean;
  /**
   * Apply the provider's buffered transcript batch (`TRANSCRIPT_DISPATCH_BATCH_MS`)
   * so a read of the store sees every event delivered so far. Every
   * provider-side settle path flushes first; an action that settles a turn has
   * to do the same or it reads a store up to one batch window stale.
   */
  flushTranscript: () => void;
  getCreateSessionRequest: () => CreateSessionRequest;
  createDetachedSession: (
    workspaceCwd?: string,
    overrides?: DetachedCreateSessionOverrides,
  ) => Promise<DaemonSessionClient>;
  createDetachedStandaloneSession: (
    overrides?: Pick<
      CreateSessionRequest,
      'approvalMode' | 'modelServiceId' | 'startupConfig'
    >,
  ) => Promise<DaemonSessionClient>;
  restoreDetachedWorktreeSession: (
    sessionId: string,
    workspaceCwd: string,
  ) => Promise<DaemonSessionClient>;
  loadDetachedSession: (
    ...args: Parameters<DaemonSessionActions['prepareSessionLoad']>
  ) => Promise<DaemonSessionClient>;
  getDefaultSessionContext: () => DaemonProductSessionContext | undefined;
  getClient?: () => DaemonClient | undefined;
  getConnection: () => DaemonConnectionState;
  getPromptStatus: () => DaemonPromptStatus;
  getEventDetailMode: () => 'full' | 'summary';
  hasSessionActivePrompt: () => boolean;
  resetCurrentSessionActivePrompt: () => void;
  abortEventStream: (sessionId?: string) => void;
  restartEventStream: (sessionId: string) => void;
  isEventStreamLive: (sessionId: string) => boolean;
  isPageHidden: () => boolean;
  detachSessionOnPageHide: (
    session: DaemonSessionClient | { sessionId: string; clientId?: string },
  ) => void;
  beginSessionCreate: () => (session: DetachableDaemonSession) => void;
  retainSessionForPageHide: (session: DaemonSessionClient) => () => void;
  getCapabilities: () => DaemonCapabilities | undefined;
  acceptedPermissions: AcceptedPermissionTracker;
  addNotice: AddDaemonSessionNotice;
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>;
  setPromptStatus: Dispatch<SetStateAction<DaemonPromptStatus>>;
  setRestoreSessionId: Dispatch<SetStateAction<string | undefined>>;
  setRestoreSessionContext: Dispatch<
    SetStateAction<DaemonProductSessionContext | undefined>
  >;
  setRestoreMode: Dispatch<SetStateAction<'load' | 'resume'>>;
  setRestoreSessionNonce: Dispatch<SetStateAction<number>>;
  setAttachSessionNonce: Dispatch<SetStateAction<number>>;
  setNewSessionNonce: Dispatch<SetStateAction<number>>;
  clearLiveJournalRepair?: () => void;
  markFreshEmptySession?: (session: DaemonSessionClient) => void;
  clearFreshEmptySession?: (session?: DaemonSessionClient) => void;
  onGeneratedUiInvalidated?: (
    owner: DaemonSessionClient,
    reason: McpAppGeneratedUiInvalidation['reason'],
    sessionId?: string,
  ) => void;
  onPromptAdmitted?: (
    owner: DaemonSessionClient,
    admission: {
      promptId: string;
      label: string;
      blockId?: string;
    },
  ) => void;
  onPromptSettled?: (event: DaemonPromptSettledEvent) => boolean;
  onContinuationAdmitted?: (
    owner: DaemonSessionClient,
    promptId: string,
  ) => void;
  onPromptRemoved?: (
    owner: DaemonSessionClient,
    promptId: string,
    // Present only when the removal bypassed the session object (the
    // stale-session branch routes to `session.client.removePendingPrompt` and
    // hands over the foreign owner session id, since `session` there is the
    // *current* session, not the prompt's owner).
    sessionId?: string,
  ) => void;
}

export function getWorkspaceModelsAfterSessionClear(
  current: DaemonConnectionState,
): DaemonConnectionState['models'] {
  if (
    current.sessionContext !== undefined &&
    current.sessionContext.kind !== 'workspace'
  ) {
    return undefined;
  }
  return current.providers
    ? mapProviderStatus(current.providers).models
    : current.models;
}

export function withPersistedReasoningPreview(
  providers: DaemonConnectionState['providers'],
  modelId: string | undefined,
  configOptions: unknown[],
): DaemonConnectionState['providers'] {
  const targetModelId = modelId ?? providers?.current?.modelId;
  const isReasoningOption = (option: unknown) =>
    typeof option === 'object' &&
    option !== null &&
    'id' in option &&
    option.id === 'reasoning_effort';
  const reasoningConfigOptions = configOptions.filter(isReasoningOption);
  if (!providers || !targetModelId || reasoningConfigOptions.length === 0) {
    return providers;
  }

  let changed = false;
  const nextProviders = providers.providers.map((provider) => {
    let providerChanged = false;
    const models = provider.models.map((model) => {
      if (
        model.modelId !== targetModelId ||
        !model.configOptions?.some(isReasoningOption)
      ) {
        return model;
      }
      changed = true;
      providerChanged = true;
      return {
        ...model,
        configOptions: [
          ...(model.configOptions ?? []).filter(
            (option) => !isReasoningOption(option),
          ),
          ...reasoningConfigOptions,
        ],
      };
    });
    return providerChanged ? { ...provider, models } : provider;
  });
  return changed ? { ...providers, providers: nextProviders } : providers;
}

export function getConnectionAfterSessionClear(
  current: DaemonConnectionState,
  clearedSessionId: string | undefined,
  preserveWorkspaceMetadata = current.sessionContext === undefined ||
    current.sessionContext.kind === 'workspace',
  dropSessionContext = false,
): DaemonConnectionState {
  const next = { ...current };
  if (!clearedSessionId || current.sessionId === clearedSessionId) {
    delete next.sessionId;
    delete next.runtimeStopped;
    delete next.runtimeStopPersistenceUnconfirmed;
    delete next.capacityRecovery;
    delete next.retainedWorktree;
    delete next.clientId;
    delete next.displayName;
    delete next.titleSource;
    delete next.tokenUsage;
    delete next.tokenCount;
    delete next.contextSummaryCount;
    delete next.goalState;
    delete next.goalReadOnly;
    delete next.freshEmptySession;
    delete next.restoredArtifacts;
    delete next.restoredArtifactsSessionId;
    delete next.artifactCountHint;
    delete next.artifactCountHintSessionId;
    delete next.displayNameHint;
    delete next.displayNameHintSessionId;
    delete next.backgroundTurn;
    delete next.finishedBackgroundTurnId;
    delete next.backgroundTurnObservedAt;
    delete next.retryStatus;
    delete next.standaloneSession;
    // Drop the session-scoped raw snapshots (both carry the cleared
    // sessionId), which also makes the effect's canReuseSessionMetadata
    // check refetch fresh data for the next session.
    delete next.supportedCommands;
    delete next.context;
    delete next.reasoning;
    delete next.workflowMode;
    delete next.workflowModePending;
    next.workflowModeStatus = 'unbound';
    if (dropSessionContext) {
      // Leaving a context (Live, in practice) has to be a real state change.
      // An undefined pending session context means "inherit from the
      // connection" downstream, so a cleared connection that still advertises
      // the old context sends the next prompt straight back into it —
      // `createSession` then rejects a live context (#12620).
      delete next.sessionContext;
    }
    if (preserveWorkspaceMetadata) {
      // Keep `commands`/`skills`: they are workspace-scoped (skills, custom,
      // MCP-prompt and workflow slash commands all live at the workspace/config
      // level, not the session), so they stay valid after the session is
      // cleared. Clearing starts a fresh deferred session that is not created
      // until the first prompt (#6066); preserving these keeps skill-backed
      // slash commands like /review autocompleting in that window — the same
      // guarantee #6153 added for the initial deferred connect. The next
      // session's available_commands_update refreshes them once it lands.
      next.models = getWorkspaceModelsAfterSessionClear(current);
    } else {
      delete next.commands;
      delete next.skills;
      delete next.models;
      delete next.currentModel;
      delete next.currentMode;
      delete next.planExecutionMode;
      delete next.contextWindow;
      delete next.providers;
      delete next.newSessionPolicy;
      delete next.gitBranch;
      delete next.gitStatus;
    }
  }
  return {
    ...next,
    status: 'connected',
    loadingTranscript: undefined,
    catchingUp: undefined,
    error: undefined,
    errorStatus: undefined,
    transcriptTooLarge: undefined,
    missingSession: false,
  };
}

export function advanceSessionRecoveryGeneration(
  generations: WeakMap<DaemonSessionClient, number>,
  session: DaemonSessionClient,
): number {
  const generation = (generations.get(session) ?? 0) + 1;
  generations.set(session, generation);
  return generation;
}

export function createDaemonSessionActions({
  store,
  sessionRef,
  getSessionAdapter,
  activePromptsRef,
  settledPromptsRef,
  pendingSessionLoadRef,
  pendingSessionLoadIdRef,
  sessionConfigGeneration,
  sessionRecoveryGeneration,
  heartbeatSupportedRef,
  manualSessionClearRef,
  skipNextCleanupDetachSessionRef,
  passiveAssistantDoneTimerRef,
  daemonActivePromptRef,
  settleRestoredActivePrompt,
  flushTranscript,
  getCreateSessionRequest,
  createDetachedSession,
  createDetachedStandaloneSession,
  restoreDetachedWorktreeSession,
  loadDetachedSession,
  getDefaultSessionContext,
  getClient,
  getConnection,
  getPromptStatus,
  getEventDetailMode,
  hasSessionActivePrompt,
  resetCurrentSessionActivePrompt,
  abortEventStream,
  restartEventStream,
  isEventStreamLive,
  isPageHidden,
  detachSessionOnPageHide,
  beginSessionCreate,
  retainSessionForPageHide,
  getCapabilities,
  acceptedPermissions,
  addNotice,
  setConnection,
  setPromptStatus,
  setRestoreSessionId,
  setRestoreSessionContext,
  setRestoreMode,
  setRestoreSessionNonce,
  setAttachSessionNonce,
  setNewSessionNonce,
  clearLiveJournalRepair = () => undefined,
  markFreshEmptySession,
  clearFreshEmptySession,
  onGeneratedUiInvalidated,
  onPromptAdmitted,
  onPromptSettled,
  onContinuationAdmitted,
  onPromptRemoved,
}: CreateDaemonSessionActionsArgs): DaemonSessionActions {
  const silentHardFailureNoticeKeys = new Set<string>();
  let noticeOwner = sessionRef.current;
  let reasoningActionToken = 0;
  let appliedReasoningActionToken = 0;
  let modelMutationGeneration = 0;
  let pendingPersistedReasoningAction: Promise<void> | undefined;
  let branchInFlight = false;
  const workflowWrites = new WeakSet<SessionConfigSync>();
  let attachmentClient = sessionRef.current?.client;
  let attachmentSessionId = sessionRef.current?.sessionId;
  let attachmentClientId = sessionRef.current?.clientId;
  const checkPageHidden = (s?: DetachableDaemonSession, msg?: string) =>
    rejectIfPageHidden(isPageHidden, detachSessionOnPageHide, s, msg);

  const adapterFor = (session: DaemonSessionClient) => {
    const adapter = getSessionAdapter?.();
    return session.restoreStrategy?.kind === 'standalone' ||
      (adapter?.supportsWorkspace &&
        session.restoreStrategy?.kind === 'workspace')
      ? adapter
      : undefined;
  };

  function applyPromptOptions(
    promptRequest: Record<string, unknown>,
    text: string,
    options?: SendPromptOptions,
  ): void {
    if (options?.retry) promptRequest['retry'] = true;
    // Workspace history stores plain text, so it cannot restore snapshot chips.
    if (
      options?.suppressInputHistory ||
      hasPossibleTablePreview(text) ||
      hasPossibleTablePreview(options?.submittedPrompt ?? '') ||
      options?.inputAnnotations?.some(
        (annotation) => annotation?.reference?.kind === 'table-selection',
      )
    ) {
      promptRequest['suppressInputHistory'] = true;
    }
    if (!options?.promptLinkId) return;
    promptRequest['promptLinkId'] = options.promptLinkId;
    if (options.promptLinkEdited !== undefined) {
      promptRequest['promptLinkEdited'] = options.promptLinkEdited;
    }
  }

  async function submitSessionPrompt(
    session: DaemonSessionClient,
    request: PromptRequest,
    signal?: AbortSignal,
    beforeDispatch?: (clientId: string | undefined) => void | Promise<void>,
  ): Promise<PromptAdmission> {
    if (
      session === sessionRef.current &&
      getCapabilities()?.features.includes('session_async_user_questions')
    ) {
      const meta = { ...request._meta, 'qwen.asyncUserQuestions': true };
      request = { ...request, _meta: meta };
    }
    const adapter = adapterFor(session);
    if (adapter) {
      signal?.throwIfAborted();
      await beforeDispatch?.(session.clientId);
      return await adapter.submitPrompt(session, request, signal);
    }
    if (beforeDispatch) {
      return session.submitPrompt(request, signal, beforeDispatch);
    }
    if (signal) return session.submitPrompt(request, signal);
    return session.submitPrompt(request);
  }

  async function refreshSessionRecovery(session: DaemonSessionClient) {
    const generation = advanceSessionRecoveryGeneration(
      sessionRecoveryGeneration,
      session,
    );
    const { context: previousContext, models } = getConnection();
    const configCurrent = previousContext
      ? undefined
      : beginSessionConfigRead(sessionConfigGeneration, session);
    const isOwner = captureConfigOwner(session);
    const context = await withActionTimeout(
      session.context(),
      'Load context timed out',
    ).catch(() => undefined);
    if (
      context &&
      sessionRef.current === session &&
      context.sessionId === session.sessionId &&
      sessionRecoveryGeneration.get(session) === generation
    ) {
      setConnection((current) => {
        if (
          sessionRef.current !== session ||
          sessionRecoveryGeneration.get(session) !== generation
        )
          return current;
        const next =
          configCurrent?.() && isOwner(current)
            ? applySessionConfigContext(current, context, models)
            : current;
        return {
          ...next,
          context: next.context
            ? { ...next.context, recovery: context.recovery }
            : { ...context, state: {} },
        };
      });
    }
  }

  function publishStandaloneWorkingDirectoryError(
    sessionId: string,
    error: unknown,
  ): void {
    const errorCode = getDaemonErrorCode(error);
    if (
      errorCode !== 'working_directory_missing' &&
      errorCode !== 'working_directory_compromised'
    ) {
      return;
    }
    setConnection((current) =>
      current.sessionId === sessionId &&
      current.sessionContext?.kind === 'standalone'
        ? {
            ...current,
            standaloneSession: {
              ...current.standaloneSession,
              errorCode,
            },
          }
        : current,
    );
  }

  function captureConfigOwner(session: DaemonSessionClient) {
    const before = getConnection();
    const state = getSessionConfigSync(sessionConfigGeneration, session);
    const client = session.client;
    const clientId = session.clientId;
    const epoch = session.eventEpoch;
    return (current = getConnection()) =>
      sessionRef.current === session &&
      session.client === client &&
      session.clientId === clientId &&
      session.eventEpoch === epoch &&
      sessionConfigGeneration.get(session) === state &&
      current.sessionId === before.sessionId &&
      sessionContextKey(current.sessionContext) ===
        sessionContextKey(before.sessionContext);
  }

  async function reconcileSessionConfig(
    session: DaemonSessionClient,
    isOwner: ReturnType<typeof captureConfigOwner>,
  ): Promise<void> {
    if (!isOwner()) return;
    const isCurrent = beginSessionConfigRead(sessionConfigGeneration, session);
    const { models } = getConnection();
    try {
      const context = await withActionTimeout(
        session.context(),
        'Refresh session configuration timed out',
      );
      setConnection((current) =>
        isOwner(current) && isCurrent()
          ? context.sessionId === session.sessionId
            ? applySessionConfigContext(current, context, models)
            : { ...current, workflowModeStatus: 'unknown' }
          : current,
      );
    } catch {
      setConnection((current) =>
        isOwner(current) && isCurrent()
          ? { ...current, workflowModeStatus: 'unknown' }
          : current,
      );
    }
  }

  async function trackSessionConfigMutation<T>(
    session: DaemonSessionClient,
    operation: Promise<T>,
    timeoutMessage: string,
    mutation = beginSessionConfigMutation(sessionConfigGeneration, session),
    reconcile = true,
  ): Promise<T> {
    const isOwner = captureConfigOwner(session);
    try {
      return await withActionTimeout(operation, timeoutMessage);
    } finally {
      mutation.finish();
      if (
        reconcile &&
        isOwner() &&
        getConnection().workflowModeStatus !== undefined
      ) {
        queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
          void reconcileSessionConfig(session, isOwner);
        });
      }
    }
  }

  function discardsSlashCommandAttachments(
    session: DaemonSessionClient,
    text: string,
    hasAttachments: boolean,
    signal?: AbortSignal,
    isCurrent: () => boolean = () => sessionRef.current === session,
  ): boolean | Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) return false;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*')) return false;
    const name = trimmed.slice(1).trim().split(/\s+/, 1)[0];
    if (!name) return false;
    if (name.includes('/') || name.includes('\\')) return false;
    // Keep this lexical gate and two-pass lookup aligned with the daemon's
    // isSlashCommand/parseSlashCommand behavior. A built-in entry marks a
    // fully loaded command snapshot; until then unresolved commands fail closed.
    // The connection's snapshot belongs to the current session only; a
    // detached client must classify against its own catalog (the async read
    // below), not the session the user navigated to.
    let commands =
      sessionRef.current === session ? getConnection().commands : undefined;
    const findCommand = () =>
      commands?.find((candidate) => candidate.name === name) ??
      commands?.find((candidate) => candidate.altNames?.includes(name));
    const command = findCommand();
    if (
      hasAttachments &&
      !command &&
      !commands?.some((candidate) => candidate.source === 'builtin-command')
    ) {
      // The classification read bounds below the default action timeout and
      // races the caller's abort so a cancelled prompt settles immediately
      // instead of after the round trip.
      const request = withActionTimeout(
        session.supportedCommands(),
        'Loading commands timed out',
        5_000,
      );
      return (
        signal ? Promise.race([request, rejectOnAbort(signal)]) : request
      ).then((status) => {
        if (!isCurrent())
          throw new Error('Session changed before prompt submission');
        if (status.unavailable) {
          setConnection((current) =>
            sessionRef.current === session
              ? { ...current, supportedCommands: status }
              : current,
          );
          throw new Error(
            'Cannot classify slash command attachments because command metadata is unavailable.',
          );
        }
        const mapped = mapSupportedCommands(status);
        commands = mapped.commands;
        setConnection((current) =>
          sessionRef.current === session
            ? { ...current, ...mapped, supportedCommands: status }
            : current,
        );
        const resolved = findCommand();
        return resolved
          ? resolved.source === 'builtin-command'
          : !commands.some(
              (candidate) => candidate.source === 'builtin-command',
            );
      });
    }
    if (command) return command.source === 'builtin-command';
    return !commands?.some(
      (candidate) => candidate.source === 'builtin-command',
    );
  }

  const supportsAttachmentUpload = () =>
    getConnection().capabilities?.features.includes('session_attachments') ===
    true;

  const PROMPT_ADMISSION_RETRY_DELAYS_MS = [400, 1200] as const;

  function waitForAdmissionRetryDelay(
    ms: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  const registerAcceptedAttachmentSources = (
    session: DaemonSessionClient,
    references: readonly DaemonSessionAttachmentReference[],
    fileReferences: readonly DaemonSessionAttachmentReference[],
    files: readonly { name: string }[],
  ): void => {
    if (
      !references.length ||
      !getConnection().capabilities?.features.includes('session_sources')
    )
      return;
    const sessionId = session.sessionId;
    const clientId = session.clientId;
    let remaining = references.map((reference) => ({
      reference,
      title:
        files[fileReferences.indexOf(reference)]?.name ??
        reference.attachmentId,
    }));
    const retry = async (): Promise<void> => {
      if (sessionRef.current !== session) return;
      const results = await Promise.allSettled(
        remaining.map(({ reference: attachment, title }) =>
          session.client.upsertSessionSource(
            sessionId,
            {
              title,
              locator: {
                type: 'attachment',
                attachmentId: attachment.attachmentId,
              },
            },
            clientId,
          ),
        ),
      );
      remaining = remaining.filter((_, index) => {
        const result = results[index];
        if (result?.status !== 'rejected') return false;
        const code = getDaemonErrorCode(result.reason);
        return (
          code !== 'source_limit_reached' &&
          code !== 'invalid_source' &&
          code !== 'source_attachment_not_found'
        );
      });
      if (sessionRef.current !== session || !remaining.length) return;
      noticeForSession(session)({
        severity: 'warning',
        category: 'user_action',
        code: 'daemon.sources.registration_failed',
        message: 'Message sent; some source details could not be saved',
        recoverable: true,
        sourceRetry: retry,
      });
    };
    void retry().catch(() => {});
  };

  const ignoreStaleNotice: AddDaemonSessionNotice = (notice) => ({
    ...notice,
    id: notice.id ?? 'stale-session-notice',
    createdAt: notice.createdAt ?? 0,
  });
  const noticeForSession = (session: DaemonSessionClient) => {
    if (sessionRef.current !== session) return ignoreStaleNotice;
    if (noticeOwner !== session) silentHardFailureNoticeKeys.clear();
    noticeOwner = session;
    return addNotice;
  };

  function clearActiveSessionState(retainedPrompt?: ActivePrompt) {
    clearLiveJournalRepair();
    silentHardFailureNoticeKeys.clear();
    for (const active of activePromptsRef.current.values()) {
      if (active !== retainedPrompt) active.controller.abort();
    }
    activePromptsRef.current.clear();
    settledPromptsRef.current.clear();
    setPromptStatus('idle');
    clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
    if (pendingSessionLoadRef.current) {
      if (
        skipNextCleanupDetachSessionRef.current?.sessionId ===
        pendingSessionLoadRef.current.sessionId
      ) {
        skipNextCleanupDetachSessionRef.current = undefined;
      }
      clearPendingLoadTimeout(pendingSessionLoadRef.current);
      detachPendingRestoredSession(pendingSessionLoadRef.current);
      pendingSessionLoadRef.current.reject(
        new DOMException('Session cleared', 'AbortError'),
      );
      pendingSessionLoadRef.current = undefined;
    }
    pendingSessionLoadIdRef.current += 1;
    store.reset();
    setRestoreSessionId(undefined);
    setRestoreSessionContext(undefined);
  }

  function startPendingSessionLoad(
    sessionId: string,
    mode: PendingSessionLoad['mode'],
    sessionContext?: DaemonProductSessionContext,
    signal?: AbortSignal,
    replaySource?: PendingSessionLoad['replaySource'],
    restoredSession?: DaemonSessionClient,
  ): Promise<void> {
    const loadId = pendingSessionLoadIdRef.current + 1;
    pendingSessionLoadIdRef.current = loadId;
    if (pendingSessionLoadRef.current) {
      clearPendingLoadTimeout(pendingSessionLoadRef.current);
      detachPendingRestoredSession(pendingSessionLoadRef.current);
      pendingSessionLoadRef.current.reject(
        new DOMException(
          `Session ${mode} superseded by a newer request`,
          'AbortError',
        ),
      );
    }
    const loadPromise = new Promise<void>((resolve, reject) => {
      const restoreTimeouts = resolveSessionRestoreTimeouts(
        getConnection().capabilities,
      );
      const watchdogTimeoutMs =
        mode === 'attach'
          ? ATTACH_WATCHDOG_TIMEOUT_MS
          : restoreTimeouts.watchdogTimeoutMs;
      const timeout =
        watchdogTimeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              if (pendingSessionLoadRef.current?.id === loadId) {
                detachPendingRestoredSession(pendingSessionLoadRef.current);
                pendingSessionLoadRef.current = undefined;
                if (sessionRef.current?.sessionId !== sessionId) {
                  manualSessionClearRef.current = true;
                  setRestoreSessionId(undefined);
                  setRestoreSessionContext(undefined);
                  setConnection((current) => {
                    if (
                      current.status !== 'connecting' ||
                      current.sessionId !== sessionId
                    ) {
                      return current;
                    }
                    return {
                      ...getConnectionAfterSessionClear(current, sessionId),
                      status: 'disconnected',
                      sessionId: undefined,
                    };
                  });
                }
                reject(
                  dispatchActionError(
                    addNotice,
                    `${capitalize(mode)} session failed`,
                    new Error(`Session ${mode} timed out`),
                    getSessionLoadNoticeOperation(mode),
                  ),
                );
              }
            }, watchdogTimeoutMs);
      pendingSessionLoadRef.current = {
        id: loadId,
        sessionId,
        mode,
        ...(sessionContext ? { sessionContext } : {}),
        timeout,
        ...(mode !== 'attach'
          ? { requestTimeoutMs: restoreTimeouts.requestTimeoutMs }
          : {}),
        resolve,
        reject,
        ...(signal ? { signal } : {}),
        ...(replaySource ? { replaySource } : {}),
        ...(restoredSession ? { restoredSession } : {}),
      };
    });
    if (pendingSessionLoadRef.current?.id === loadId) {
      pendingSessionLoadRef.current.completion = loadPromise;
    }
    return loadPromise;
  }

  async function detachIfUnclaimed(
    session: DaemonSessionClient,
    detach: () => Promise<void>,
  ) {
    const { sessionId } = session;
    const context = sessionContextKey(daemonClientSessionContext(session));
    const returning = pendingSessionLoadRef.current;
    if (
      returning?.sessionId === sessionId &&
      sessionContextKey(returning.sessionContext) === context
    ) {
      await returning.completion?.catch(() => undefined);
    }
    const current = sessionRef.current;
    if (
      current === session ||
      (session.clientId &&
        current?.sessionId === sessionId &&
        current.clientId === session.clientId &&
        sessionContextKey(daemonClientSessionContext(current)) === context)
    ) {
      return;
    }
    await detach();
  }

  function deferFirstPromptDetach(
    session: DaemonSessionClient,
    detach: () => Promise<void>,
    activePrompt: ActivePrompt | undefined,
  ): boolean {
    const preparation = firstPromptPreparations.get(session);
    if (preparation?.retainAttachedSession?.()) {
      firstPromptPreparations.delete(session);
      preparation.bound = false;
      return true;
    }
    return activePrompt?.deferDetach?.(session, detach) ?? false;
  }

  function startSessionSwitch(
    sessionId: string,
    mode: 'load' | 'resume',
    options?: {
      workspaceCwd?: string;
      sessionContext?: DaemonProductSessionContext;
      reconcilePromptActivity?: boolean;
      artifactCountHint?: number;
      displayNameHint?: string;
      failureAction?: string;
      failureOperation?: DaemonNoticeOperation;
      restoredSession?: DaemonSessionClient;
    },
    signal?: AbortSignal,
    replaySource?: PendingSessionLoad['replaySource'],
  ): Promise<void> {
    let restoredAdopted = false;
    const detachUnadoptedRestored = () => {
      if (!restoredAdopted && options?.restoredSession) {
        void options.restoredSession.detach().catch(() => {});
      }
    };
    if (replaySource !== 'memory') {
      clearLiveJournalRepair();
    }
    if (signal?.aborted) {
      detachUnadoptedRestored();
      return Promise.reject(
        new DOMException('Session load cancelled', 'AbortError'),
      );
    }
    const pageHideError = checkPageHidden(
      options?.restoredSession,
      'Session load interrupted by pagehide',
    );
    if (pageHideError) return Promise.reject(pageHideError);
    let targetSessionContext: DaemonProductSessionContext | undefined;
    let targetWorkspaceCwd: string | undefined;
    let currentSession: DaemonSessionClient | undefined;
    let currentSessionId: string | undefined;
    let currentConnection: ReturnType<typeof getConnection>;
    let currentSessionContext: DaemonProductSessionContext | undefined;
    let loadPromise: Promise<void>;
    try {
      manualSessionClearRef.current = false;
      currentSession = sessionRef.current;
      currentSessionId = currentSession?.sessionId;
      currentConnection = getConnection();
      currentSessionContext =
        currentConnection.sessionContext ??
        (currentConnection.workspaceCwd
          ? { kind: 'workspace' as const, cwd: currentConnection.workspaceCwd }
          : daemonClientSessionContext(currentSession));
      const fallbackContext = currentConnection.error
        ? getDefaultSessionContext()
        : (currentSessionContext ?? getDefaultSessionContext());
      targetSessionContext = resolveActionSessionContext(
        options?.sessionContext,
        options?.workspaceCwd,
        fallbackContext,
      );
      targetWorkspaceCwd =
        targetSessionContext?.kind === 'workspace'
          ? targetSessionContext.cwd
          : undefined;
      loadPromise = startPendingSessionLoad(
        sessionId,
        mode,
        targetSessionContext,
        signal,
        replaySource,
        options?.restoredSession,
      );
      restoredAdopted = true;
    } catch (error) {
      detachUnadoptedRestored();
      throw error;
    }
    const pendingLoad = pendingSessionLoadRef.current;
    if (pendingLoad && options?.reconcilePromptActivity) {
      pendingLoad.reconcilePromptActivity = true;
    }
    const activePrompt = currentSessionId
      ? activePromptsRef.current.get(currentSessionId)
      : undefined;
    activePrompt?.reject?.(
      new DOMException('Session switch interrupted prompt wait', 'AbortError'),
    );
    if (currentSessionId) {
      activePromptsRef.current.delete(currentSessionId);
    }
    daemonActivePromptRef.current = undefined;
    resetCurrentSessionActivePrompt();
    const reloadingCurrentSession =
      mode === 'load' &&
      currentSessionId === sessionId &&
      sessionContextKey(currentSessionContext) ===
        sessionContextKey(targetSessionContext);
    const crossesNonWorkspaceBoundary =
      sessionContextKey(currentSessionContext) !==
        sessionContextKey(targetSessionContext) &&
      (currentSessionContext?.kind === 'standalone' ||
        currentSessionContext?.kind === 'live' ||
        targetSessionContext?.kind === 'standalone' ||
        targetSessionContext?.kind === 'live');
    const switchesNonWorkspaceSession =
      currentConnection.sessionId !== undefined &&
      currentConnection.sessionId !== sessionId &&
      currentSessionContext?.kind === targetSessionContext?.kind &&
      (targetSessionContext?.kind === 'standalone' ||
        targetSessionContext?.kind === 'live');
    if (!reloadingCurrentSession) {
      sessionRef.current = undefined;
      if (currentSession) abortEventStream(currentSession.sessionId);
    }
    if (currentSession) {
      const detachCurrentSession = () =>
        detachOutgoingSession(currentSession, retainSessionForPageHide);
      if (reloadingCurrentSession) {
        skipNextCleanupDetachSessionRef.current = currentSession;
        void loadPromise
          .then(detachCurrentSession, () => undefined)
          .finally(() => {
            if (skipNextCleanupDetachSessionRef.current === currentSession) {
              skipNextCleanupDetachSessionRef.current = undefined;
            }
          });
      } else if (
        !deferFirstPromptDetach(
          currentSession,
          detachCurrentSession,
          activePrompt,
        )
      ) {
        void detachCurrentSession();
      }
    }
    if (!reloadingCurrentSession) {
      const displayNameHintFields = resolveSwitchDisplayNameHint(
        getClient?.(),
        sessionId,
        targetWorkspaceCwd,
        options?.displayNameHint,
        options?.restoredSession?.session?.displayName,
      );
      setConnection((current) => {
        const base =
          crossesNonWorkspaceBoundary || switchesNonWorkspaceSession
            ? getConnectionAfterSessionClear(current, currentSessionId, false)
            : current;
        return {
          ...base,
          status: 'connecting',
          retainedWorktree: undefined,
          sessionId,
          sessionContext: targetSessionContext,
          workspaceCwd: targetWorkspaceCwd,
          gitBranch:
            current.workspaceCwd === targetWorkspaceCwd
              ? base.gitBranch
              : undefined,
          standaloneSession: undefined,
          clientId: undefined,
          displayName: undefined,
          titleSource: undefined,
          backgroundTurn: undefined,
          finishedBackgroundTurnId: undefined,
          backgroundTurnObservedAt: undefined,
          goalState: undefined,
          error: undefined,
          errorStatus: undefined,
          transcriptTooLarge: retainTranscriptTooLarge(
            current.transcriptTooLarge,
            sessionId,
          ),
          missingSession: false,
          loadingTranscript: true,
          catchingUp: undefined,
          // Click-time artifact count from the list summary, keyed like the
          // restored snapshot so the optimistic switch cannot leak it across
          // sessions. Both fields move together; no hint clears any stale one.
          artifactCountHint: options?.artifactCountHint,
          artifactCountHintSessionId:
            options?.artifactCountHint !== undefined ? sessionId : undefined,
          ...displayNameHintFields,
        };
      });
    }
    if (!reloadingCurrentSession || !options?.reconcilePromptActivity) {
      setPromptStatus('idle');
    }
    settledPromptsRef.current.clear();
    clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
    if (!reloadingCurrentSession) store.reset();
    setRestoreMode(mode);
    setRestoreSessionId(sessionId);
    setRestoreSessionContext(targetSessionContext);
    setRestoreSessionNonce((nonce) => nonce + 1);
    return loadPromise.catch((error: unknown) => {
      if (
        pendingLoad?.reconcilePromptActivity &&
        pendingSessionLoadIdRef.current !== pendingLoad.id
      ) {
        throw error;
      }
      // The failed target stays visible (sessionId + workspaceCwd) so the UI
      // can render the load error in context. Only mark the connection as
      // failed; the next switch's workspace derivation skips a failed
      // connection so it cannot inherit this target's workspace. While this
      // load is still the current one — a superseding load has already
      // replaced the connecting state.
      if (
        !isAbortError(error) &&
        (pendingSessionLoadRef.current === undefined ||
          pendingSessionLoadRef.current === pendingLoad)
      ) {
        if (
          pendingLoad?.reconcilePromptActivity &&
          getConnection().sessionId === sessionId &&
          !hasLocallySubmittedPrompt(activePromptsRef.current, sessionId)
        ) {
          setPromptStatus('idle');
        }
        setConnection((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
          errorStatus: extractHttpStatus(error),
          standaloneSession:
            targetSessionContext?.kind === 'standalone'
              ? {
                  ...current.standaloneSession,
                  errorCode: getDaemonErrorCode(error),
                }
              : undefined,
          loadingTranscript: undefined,
          catchingUp: undefined,
          // The failed target stays visible (sessionId + workspaceCwd
          // above), but its click-time count must not outlive the load:
          // no snapshot or cache entry will ever retire it on this path.
          artifactCountHint: undefined,
          artifactCountHintSessionId: undefined,
          displayNameHint: undefined,
          displayNameHintSessionId: undefined,
        }));
      }
      if (
        isSystemOverloadedError(error) ||
        getWorktreeRestoreIntegrityError(error)
      ) {
        throw dispatchActionError(
          addNotice,
          options?.failureAction ?? `${capitalize(mode)} session failed`,
          error,
          options?.failureOperation ?? getSessionLoadNoticeOperation(mode),
          isSystemOverloadedError(error)
            ? { code: 'system_overloaded' }
            : undefined,
        );
      }
      throw error;
    });
  }

  async function submitPermissionResponse(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean> {
    const session = requireSessionForAction(
      addNotice,
      sessionRef.current,
      'Permission response failed',
      'submit_permission',
    );
    let applied: boolean;
    try {
      applied = await withActionTimeout(
        session.respondToSessionPermission(requestId, response),
        'Permission response timed out',
      );
    } catch (error) {
      noteLocalOnlyRefusal(error, session.client, requestId);
      throw dispatchActionError(
        addNotice,
        'Permission response failed',
        error,
        'submit_permission',
      );
    }
    if (sessionRef.current === session) {
      const streamLive = isEventStreamLive(session.sessionId);
      const isCancelled = response.outcome.outcome === 'cancelled';
      const consensusSelection =
        !isCancelled && isConsensusPermissionPolicy(getCapabilities());
      if (applied && !consensusSelection) {
        flushTranscript();
        const entry: AcceptedPermissionEntry = {
          sessionId: session.sessionId,
          requestId,
          outcome: formatPermissionResponseOutcome(response),
          ...(session.clientId ? { voterClientId: session.clientId } : {}),
        };
        if (!streamLive) {
          if (
            isCancelled ||
            !acceptedPermissions.isPartialVote(session.sessionId, requestId)
          ) {
            if (isCancelled) {
              acceptedPermissions.clearRequest(session.sessionId, requestId);
            }
            resolvePendingPermissionInStore(store, entry);
          }
        } else if (hasPendingPermissionInStore(store, requestId)) {
          acceptedPermissions.record(entry);
        }
      }
      if (!streamLive && !getSessionAdapter?.()) {
        restartEventStream(session.sessionId);
      }
    }
    return applied;
  }

  const actions: DaemonSessionActions = {
    setDaemonActivePrompt(
      active,
      owner = {
        workspaceCwd: sessionRef.current?.workspaceCwd,
        sessionId: sessionRef.current?.sessionId,
      },
      backgroundTurn,
      requestStartedAt,
    ) {
      backgroundTurn = parseDaemonBackgroundTurn(backgroundTurn);
      const connection = getConnection();
      const backstopSession = sessionRef.current;
      if (
        backstopSession !== undefined &&
        connection.sessionId === backstopSession.sessionId &&
        (backstopSession.workspaceCwd !== owner.workspaceCwd ||
          backstopSession.sessionId !== owner.sessionId)
      ) {
        return;
      }
      if (
        connection.sessionId === owner.sessionId &&
        backstopSession?.sessionId === owner.sessionId &&
        backstopSession?.workspaceCwd === owner.workspaceCwd &&
        requestStartedAt !== undefined &&
        requestStartedAt <= (connection.backgroundTurnObservedAt ?? -Infinity)
      )
        return;
      const previous = daemonActivePromptRef.current;
      const pendingLoad = pendingSessionLoadRef.current;
      const reconcilingActivity =
        pendingLoad?.reconcilePromptActivity === true &&
        pendingLoad.sessionId === owner.sessionId &&
        backstopSession?.workspaceCwd === owner.workspaceCwd;
      if (
        reconcilingActivity &&
        previous?.active === false &&
        previous.sessionId === owner.sessionId &&
        previous.workspaceCwd === owner.workspaceCwd &&
        active !== false
      ) {
        // Completion observed during recovery outranks older active samples.
        return;
      }
      daemonActivePromptRef.current = { active, ...owner };
      if (
        active !== undefined &&
        backstopSession?.sessionId === owner.sessionId &&
        backstopSession?.workspaceCwd === owner.workspaceCwd
      ) {
        setConnection((current) => {
          const nextBackgroundTurn =
            current.finishedBackgroundTurnId === backgroundTurn?.turnId
              ? undefined
              : backgroundTurn;
          return current.backgroundTurn === nextBackgroundTurn
            ? current
            : {
                ...current,
                backgroundTurn: nextBackgroundTurn,
                backgroundTurnObservedAt:
                  requestStartedAt ?? current.backgroundTurnObservedAt,
                finishedBackgroundTurnId:
                  current.backgroundTurn && !nextBackgroundTurn
                    ? current.backgroundTurn.turnId
                    : current.finishedBackgroundTurnId,
              };
        });
      }
      // A fresh `false` is a settle signal even when this provider has not seen
      // the preceding `true`; that is how a restored prompt is released after
      // the first post-attach live-state poll. The bridge withholds cached
      // answers until that fresh poll. Losing a previously known `true`
      // reconciles a running observer against a fresh load snapshot.
      // Gaining `true` never revives a finished turn: the live-state poll
      // trails the event stream, so reviving would flash the indicator back on
      // for one poll interval after every turn_complete. A turn that really is
      // still running is revived by its next event, as it was before this
      // signal existed.
      const lostAuthority =
        previous?.active === true &&
        previous.workspaceCwd === owner.workspaceCwd &&
        previous.sessionId === owner.sessionId;
      if (
        backstopSession === undefined ||
        backstopSession.workspaceCwd !== owner.workspaceCwd ||
        backstopSession.sessionId !== owner.sessionId ||
        active === true ||
        (!lostAuthority && active !== false)
      ) {
        return;
      }
      // Terminal events normally settle the turn well before this. This is the
      // backstop for the ones that never arrive (dropped stream, daemon
      // restart mid-turn), so a pane held alive through silent tool gaps
      // cannot stay stuck on a turn the daemon already finished (#9487).
      // A prompt this browser submitted settles via its own terminal handling;
      // a lagging live-state sample must not cut it short. A *restored* prompt
      // (the /load snapshot after a refresh) has no local terminal handling —
      // the event stream is its only settle path, which is exactly the failure
      // this backstop covers — so settle it here rather than deferring to it.
      if (
        hasLocallySubmittedPrompt(
          activePromptsRef.current,
          backstopSession.sessionId,
        )
      ) {
        return;
      }
      if (active === undefined && getPromptStatus() !== 'idle') {
        void startSessionSwitch(backstopSession.sessionId, 'load', {
          sessionContext:
            connection.sessionContext ??
            daemonClientSessionContext(backstopSession),
          reconcilePromptActivity: true,
        }).catch(() => undefined);
        return;
      }
      const settledRestoredPrompt = settleRestoredActivePrompt();
      if (
        !lostAuthority &&
        !settledRestoredPrompt &&
        !connection.backgroundTurn &&
        !reconcilingActivity
      )
        return;
      // Commit the buffered batch before reading the store. Without this the
      // read races the 16ms window: a chunk burst still buffered at flip time
      // lands *after* the `assistant.done` below, and the reducer mints a fresh
      // `streaming: true` block that nothing is left to close — the final
      // message then renders a streaming cursor forever. Flushing first folds
      // that burst into the block this settle closes.
      flushTranscript();
      if (store.getSnapshot().activeAssistantBlockId) {
        store.dispatch({ type: 'assistant.done', reason: 'daemon_idle' });
        clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      }
      // Still no active block after the flush: nothing to close, and an armed
      // passive timer (if any) stays armed harmlessly — it no-ops without an
      // active block.
      // A turn settled from live state rather than from a terminal event is
      // the interesting case for an oncall report: it says the event stream
      // never delivered one.
      console.debug(
        '[DaemonSessionActions] settled turn from daemon prompt state (sessionId=%s, daemonActivePrompt=%s)',
        backstopSession.sessionId,
        String(active),
      );
      setPromptStatus('idle');
    },

    async sendPrompt(text, options) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Prompt failed',
        'send_prompt',
      );
      const sessionId = session.sessionId;
      if (activePromptsRef.current.has(sessionId)) {
        throw dispatchActionError(
          addNotice,
          'Prompt failed',
          'A prompt is already in progress',
          'send_prompt',
        );
      }
      clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      clearFreshEmptySession?.(session);
      const { blocks } = store.getSnapshot();
      const localPrompt = {
        sessionId,
        startedAt: Date.now(),
        previousPromptBlockId: getLatestHookPromptBlockId(blocks),
      };
      setConnection((current) => ({ ...current, localPrompt }));
      setPromptStatus('waiting');
      const ctrl = new AbortController();
      let detachAfterSubmission: (() => Promise<void>) | undefined;
      const activePrompt: ActivePrompt = {
        controller: ctrl,
        replayedTurnEvents: new Map(),
      };
      if (options?.keepOnNavigation) {
        activePrompt.deferDetach = (owner, detach) => {
          if (
            owner !== session ||
            activePrompt.promptId !== undefined ||
            ctrl.signal.aborted
          ) {
            return false;
          }
          detachAfterSubmission = () => detachIfUnclaimed(session, detach);
          return true;
        };
      }
      activePromptsRef.current.set(sessionId, activePrompt);
      const ownsSubmission = () =>
        sessionRef.current === session || detachAfterSubmission !== undefined;
      const canUploadAttachments = supportsAttachmentUpload();
      let admissionError = false;
      let beforeDispatchFailed = false;
      try {
        const normalizedImages = normalizePromptImages(options?.images);
        const normalizedFiles = normalizePromptFiles(options?.files);
        const classification = discardsSlashCommandAttachments(
          session,
          text,
          normalizedImages.length > 0 || normalizedFiles.length > 0,
          ctrl.signal,
          ownsSubmission,
        );
        const discardAttachments =
          typeof classification === 'boolean'
            ? classification
            : await classification;
        if (!ownsSubmission())
          throw new Error('Session changed before prompt submission');
        ctrl.signal.throwIfAborted();
        const adapter = adapterFor(session);
        if (adapter) {
          await session.waitForEventStream(ctrl.signal);
          if (!ownsSubmission()) {
            throw new Error('Session changed before prompt submission');
          }
        }
        const displayedImages = discardAttachments
          ? []
          : normalizedImages.map(({ data, mimeType }) => ({ data, mimeType }));
        const displayedFiles = discardAttachments ? [] : normalizedFiles;
        const inputAnnotations =
          options?.inputAnnotations && options.inputAnnotations.length > 0
            ? options.inputAnnotations
            : undefined;
        const shouldRecordUserMessage =
          options?.optimisticUserMessage !== false;
        const shouldAppendOptimisticMessage =
          !adapter && shouldRecordUserMessage;
        const optimisticMessageAppended =
          sessionRef.current === session &&
          shouldAppendOptimisticMessage &&
          !options?.beforeDispatch;
        let optimisticBlockId: string | undefined = options?.bindBlockId;
        if (optimisticMessageAppended) {
          optimisticBlockId =
            appendLocalPromptMessage(
              store,
              text,
              displayedImages,
              displayedFiles,
              [],
              true,
              inputAnnotations,
            ) ?? optimisticBlockId;
        }
        let uploaded: Awaited<
          ReturnType<typeof promptContentWithUploadedAttachments>
        >;
        try {
          uploaded = await promptContentWithUploadedAttachments(
            session,
            text,
            normalizedImages,
            normalizedFiles,
            discardAttachments,
            canUploadAttachments,
            ctrl.signal,
          );
        } catch (error) {
          if (
            sessionRef.current === session &&
            shouldRecordUserMessage &&
            !optimisticMessageAppended
          ) {
            appendLocalPromptMessage(
              store,
              text,
              displayedImages,
              displayedFiles,
              [],
              true,
              inputAnnotations,
            );
          }
          throw error instanceof AttachmentUploadError ? error.reason : error;
        }
        if (ctrl.signal.aborted) {
          await removeUploadedAttachments(session, uploaded.references);
          if (
            sessionRef.current === session &&
            shouldRecordUserMessage &&
            !optimisticMessageAppended &&
            !options?.beforeDispatch
          ) {
            appendLocalPromptMessage(
              store,
              text,
              displayedImages,
              displayedFiles,
              [],
              true,
              inputAnnotations,
            );
          }
          ctrl.signal.throwIfAborted();
        }
        const promptRequest: Record<string, unknown> = {
          prompt: appendExtraPromptBlocks(
            uploaded.content,
            options?.extraBlocks,
          ),
          eventDetailMode: getEventDetailMode(),
        };
        if (options?.idempotencyKey) {
          promptRequest['idempotencyKey'] = options.idempotencyKey;
        }
        options?.onAdmissionStarted?.();
        if (inputAnnotations || typeof options?.submittedPrompt === 'string') {
          promptRequest['_meta'] = {
            ...(typeof options?.submittedPrompt === 'string'
              ? { 'qwen.submittedPrompt': options.submittedPrompt }
              : {}),
            ...(inputAnnotations ? { inputAnnotations } : {}),
          };
        }
        applyPromptOptions(promptRequest, text, options);
        let accepted: PromptAdmission;
        const guardedBeforeDispatch = options?.beforeDispatch
          ? (clientId: string | undefined): void | Promise<void> => {
              beforeDispatchFailed = false;
              try {
                const result = options.beforeDispatch!(clientId);
                if (
                  result &&
                  typeof (result as Promise<void>).then === 'function'
                ) {
                  return (result as Promise<void>).catch((error: unknown) => {
                    beforeDispatchFailed = true;
                    throw error;
                  });
                }
                return result;
              } catch (error) {
                beforeDispatchFailed = true;
                throw error;
              }
            }
          : undefined;
        try {
          const request = promptRequest as PromptRequest;
          for (let attempt = 0; ; attempt += 1) {
            beforeDispatchFailed = false;
            try {
              accepted = await submitSessionPrompt(
                session,
                request,
                ctrl.signal,
                guardedBeforeDispatch,
              );
              break;
            } catch (error) {
              const retryDelayMs = PROMPT_ADMISSION_RETRY_DELAYS_MS[attempt];
              if (
                beforeDispatchFailed ||
                !options?.idempotencyKey ||
                adapter ||
                retryDelayMs === undefined ||
                ctrl.signal.aborted ||
                !ownsSubmission() ||
                isAbortError(error) ||
                isDefinitelyRejectedPromptAdmission(error)
              ) {
                throw error;
              }
              await waitForAdmissionRetryDelay(retryDelayMs, ctrl.signal);
              if (!ownsSubmission()) {
                throw new DOMException(
                  'Session changed before prompt retry',
                  'AbortError',
                );
              }
            }
          }
        } catch (error) {
          admissionError = true;
          publishStandaloneWorkingDirectoryError(sessionId, error);
          const definiteRejection = isDefinitelyRejectedPromptAdmission(error);
          if (definiteRejection) {
            await removeUploadedAttachments(session, uploaded.references);
          }
          if (
            sessionRef.current === session &&
            shouldRecordUserMessage &&
            !optimisticMessageAppended &&
            !beforeDispatchFailed &&
            !(options?.beforeDispatch && isAbortError(error))
          ) {
            appendLocalPromptMessage(
              store,
              text,
              displayedImages,
              displayedFiles,
              definiteRejection ? [] : uploaded.fileReferences,
              definiteRejection,
              inputAnnotations,
            );
          } else if (sessionRef.current === session && !definiteRejection) {
            syncOptimisticPromptFiles(
              store,
              optimisticBlockId,
              displayedFiles,
              uploaded.fileReferences,
            );
          }
          throw error;
        } finally {
          setConnection((current) => {
            const clientId = session.clientId;
            if (
              sessionRef.current !== session ||
              current.sessionId !== session.sessionId ||
              !clientId ||
              current.clientId === clientId
            ) {
              return current;
            }
            return { ...current, clientId };
          });
        }
        if (detachAfterSubmission) {
          void accepted.completion?.catch(() => {});
          options?.onAdmitted?.({ promptId: accepted.promptId });
          // The daemon owns the turn now; the visible session no longer waits for it.
          return { stopReason: 'cancelled' };
        }
        if (
          sessionRef.current === session &&
          shouldAppendOptimisticMessage &&
          !optimisticMessageAppended
        ) {
          const appendedId = appendLocalPromptMessage(
            store,
            text,
            displayedImages,
            displayedFiles,
            uploaded.fileReferences,
            false,
            inputAnnotations,
          );
          if (onPromptAdmitted && appendedId) optimisticBlockId = appendedId;
        } else if (sessionRef.current === session) {
          syncOptimisticPromptFiles(
            store,
            optimisticBlockId,
            displayedFiles,
            uploaded.fileReferences,
          );
        }
        const active = activePromptsRef.current.get(sessionId);
        if (active?.controller === ctrl) active.promptId = accepted.promptId;
        onPromptAdmitted?.(session, {
          promptId: accepted.promptId,
          label: text,
          ...(optimisticBlockId ? { blockId: optimisticBlockId } : {}),
        });
        if (
          !adapter &&
          activePromptsRef.current.get(sessionId)?.controller === ctrl
        ) {
          restartEventStream(sessionId);
        }
        registerAcceptedAttachmentSources(
          session,
          uploaded.references,
          uploaded.fileReferences,
          displayedFiles,
        );
        // The prompt is admitted to the session here — signal it before we wait
        // out the (possibly long) turn, so an admission-only caller can proceed.
        options?.onAdmitted?.({ promptId: accepted.promptId });
        const turnResult = waitForAcceptedPromptCompletion(
          activePromptsRef.current,
          settledPromptsRef.current,
          sessionId,
          ctrl,
          accepted.promptId,
        );
        void accepted.completion
          ?.then(() => {
            const active = activePromptsRef.current.get(sessionId);
            if (active?.controller !== ctrl || !active.resolve) return;
            if (sessionRef.current === session) {
              flushTranscript();
              clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
              store.dispatch({ type: 'assistant.done', reason: 'end_turn' });
            }
            active.resolve({ stopReason: 'end_turn' });
            onPromptSettled?.({
              sessionId,
              promptId: accepted.promptId,
              outcome: 'completed',
              stopReason: 'end_turn',
            });
          })
          .catch((error: unknown) => {
            const active = activePromptsRef.current.get(sessionId);
            if (active?.controller === ctrl) active.reject?.(error);
          });
        try {
          return await turnResult;
        } catch (error) {
          if (accepted.completion && !isDaemonTurnError(error)) {
            const cancelled = isAbortError(error);
            onPromptSettled?.({
              sessionId,
              promptId: accepted.promptId,
              originatorClientId: session.clientId,
              outcome: cancelled ? 'cancelled' : 'failed',
              ...(cancelled
                ? { stopReason: 'cancelled' }
                : {
                    error: {
                      message:
                        error instanceof Error ? error.message : String(error),
                    },
                  }),
            });
          }
          throw error;
        }
      } catch (error) {
        if (isAbortError(error)) {
          if (sessionRef.current?.sessionId === sessionId) {
            store.dispatch({ type: 'assistant.done', reason: 'cancelled' });
          }
          if (options?.source === 'mcp-app' && admissionError) throw error;
          return { stopReason: 'cancelled' };
        }
        if (beforeDispatchFailed) {
          if (sessionRef.current?.sessionId === sessionId) {
            store.dispatch({ type: 'assistant.done', reason: 'cancelled' });
          }
          throw error;
        }
        if (isDaemonTurnError(error)) {
          throw error;
        }
        if (sessionRef.current?.sessionId === sessionId) {
          store.dispatch({ type: 'assistant.done', reason: 'error' });
        }
        if (options?.source === 'mcp-app' && admissionError) {
          throw error;
        }
        if (
          admissionError &&
          detachAfterSubmission &&
          sessionRef.current !== session
        ) {
          console.warn(
            '[DaemonSessionActions] deferred first prompt admission failed:',
            error,
          );
        }
        throw dispatchActionError(
          noticeForSession(session),
          'Prompt failed',
          error,
          'send_prompt',
        );
      } finally {
        void detachAfterSubmission?.();
        setConnection((current) => {
          if (current.localPrompt !== localPrompt) return current;
          const next = { ...current };
          delete next.localPrompt;
          return next;
        });
        const active = activePromptsRef.current.get(sessionId);
        if (active?.controller === ctrl) {
          activePromptsRef.current.delete(sessionId);
        }
        if (
          sessionRef.current?.sessionId === sessionId &&
          !hasSessionActivePrompt()
        ) {
          setPromptStatus('idle');
        }
      }
    },

    async continueSession(options = {}) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Continue failed',
        'continue_session',
      );
      const sessionId = session.sessionId;
      if (hasSessionActivePrompt() || activePromptsRef.current.has(sessionId)) {
        throw dispatchActionError(
          addNotice,
          'Continue failed',
          'A prompt is already in progress',
          'continue_session',
        );
      }
      const connection = getConnection();
      if (
        connection.status !== 'connected' ||
        connection.sessionId !== sessionId ||
        connection.loadingTranscript ||
        connection.catchingUp ||
        connection.context?.sessionId !== sessionId ||
        connection.context?.recovery?.canContinue !== true
      ) {
        throw dispatchActionError(
          addNotice,
          'Continue failed',
          'Session has no resumable interrupted turn',
          'continue_session',
        );
      }
      const ctrl = new AbortController();
      const sessionLoadId = pendingSessionLoadIdRef.current;
      const isCurrentConversation = () =>
        pendingSessionLoadIdRef.current === sessionLoadId &&
        getConnection().sessionId === sessionId &&
        getConnection().workspaceCwd === connection.workspaceCwd &&
        (sessionRef.current?.sessionId === sessionId ||
          activePromptsRef.current.get(sessionId)?.controller === ctrl);
      let admitted = false;
      let refreshRecovery = false;
      activePromptsRef.current.set(sessionId, {
        controller: ctrl,
        replayedTurnEvents: new Map(),
      });
      clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      setPromptStatus('waiting');
      advanceSessionRecoveryGeneration(sessionRecoveryGeneration, session);
      setConnection((current) =>
        sessionRef.current === session
          ? {
              ...current,
              context: current.context?.recovery
                ? {
                    ...current.context,
                    recovery: {
                      ...current.context.recovery,
                      canContinue: false,
                    },
                  }
                : current.context,
            }
          : current,
      );
      try {
        const accepted = await session.continueSession(ctrl.signal, options);
        admitted = accepted.accepted;
        refreshRecovery = !admitted;
        if (!accepted.accepted || !isCurrentConversation()) return;
        const active = activePromptsRef.current.get(sessionId);
        if (active?.controller === ctrl) {
          active.promptId = accepted.promptId;
        }
        onContinuationAdmitted?.(
          sessionRef.current ?? session,
          accepted.promptId,
        );
        if (activePromptsRef.current.get(sessionId)?.controller === ctrl) {
          restartEventStream(sessionId);
        }
        await waitForAcceptedPromptCompletion(
          activePromptsRef.current,
          settledPromptsRef.current,
          sessionId,
          ctrl,
          accepted.promptId,
        );
      } catch (error) {
        refreshRecovery =
          !admitted &&
          error instanceof DaemonHttpError &&
          error.status >= 400 &&
          error.status < 500;
        if (!isCurrentConversation()) throw error;
        if (isAbortError(error)) {
          store.dispatch({ type: 'assistant.done', reason: 'cancelled' });
          return;
        }
        if (isDaemonTurnError(error)) throw error;
        // A lost admission response leaves recovery disabled until a server
        // event or a reload reconciles it. Never automatically POST again.
        publishStandaloneWorkingDirectoryError(sessionId, error);
        throw dispatchActionError(
          addNotice,
          'Continue failed',
          error,
          'continue_session',
        );
      } finally {
        const currentConversation = isCurrentConversation();
        if (activePromptsRef.current.get(sessionId)?.controller === ctrl) {
          activePromptsRef.current.delete(sessionId);
        }
        if (
          currentConversation &&
          !hasSessionActivePrompt() &&
          !store.getSnapshot().activeAssistantBlockId
        ) {
          setPromptStatus('idle');
        }
        const currentSession = sessionRef.current;
        if (
          currentConversation &&
          currentSession?.sessionId === sessionId &&
          refreshRecovery
        ) {
          await refreshSessionRecovery(currentSession);
        }
      }
    },

    async submitPrompt(text, options) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Prompt failed',
        'send_prompt',
      );
      if (options?.sessionId && session.sessionId !== options.sessionId) {
        throw new Error('Session changed before prompt submission');
      }
      clearFreshEmptySession?.(session);
      const normalizedImages = normalizePromptImages(options?.images);
      const normalizedFiles = normalizePromptFiles(options?.files);
      const classification = discardsSlashCommandAttachments(
        session,
        text,
        normalizedImages.length > 0 || normalizedFiles.length > 0,
        options?.signal,
      );
      const discardAttachments =
        typeof classification === 'boolean'
          ? classification
          : await classification;
      if (sessionRef.current !== session)
        throw new Error('Session changed before prompt submission');
      if (typeof classification !== 'boolean')
        options?.signal?.throwIfAborted();
      const adapter = adapterFor(session);
      if (adapter) {
        await session.waitForEventStream(options?.signal);
        if (sessionRef.current !== session) {
          throw new Error('Session changed before prompt submission');
        }
      }
      const displayedImages = discardAttachments
        ? []
        : normalizedImages.map(({ data, mimeType }) => ({ data, mimeType }));
      const displayedFiles = discardAttachments ? [] : normalizedFiles;
      const inputAnnotations =
        options?.inputAnnotations && options.inputAnnotations.length > 0
          ? options.inputAnnotations
          : undefined;
      const shouldRecordUserMessage = options?.optimisticUserMessage !== false;
      const shouldAppendOptimisticMessage = !adapter && shouldRecordUserMessage;
      const optimisticMessageAppended =
        sessionRef.current === session && shouldAppendOptimisticMessage;
      let optimisticBlockId: string | undefined;
      if (optimisticMessageAppended) {
        optimisticBlockId = appendLocalPromptMessage(
          store,
          text,
          displayedImages,
          displayedFiles,
          [],
          true,
          inputAnnotations,
        );
      }
      let uploaded: Awaited<
        ReturnType<typeof promptContentWithUploadedAttachments>
      >;
      try {
        uploaded = await promptContentWithUploadedAttachments(
          session,
          text,
          normalizedImages,
          normalizedFiles,
          discardAttachments,
          supportsAttachmentUpload(),
          options?.signal,
        );
        // Only a cancelled upload has a payload that must not be submitted.
        // Without uploads the prompt still goes through admission so the
        // accepted id can be removed exactly by the aborted-signal path below.
        if (options?.signal?.aborted && uploaded.references.length > 0) {
          await removeUploadedAttachments(session, uploaded.references);
          options.signal.throwIfAborted();
        }
      } catch (error) {
        if (
          sessionRef.current === session &&
          shouldRecordUserMessage &&
          !optimisticMessageAppended
        ) {
          appendLocalPromptMessage(
            store,
            text,
            displayedImages,
            displayedFiles,
            [],
            true,
            inputAnnotations,
          );
        }
        throw error instanceof AttachmentUploadError ? error.reason : error;
      }
      const promptRequest: Record<string, unknown> = {
        prompt: appendExtraPromptBlocks(uploaded.content, options?.extraBlocks),
        eventDetailMode: getEventDetailMode(),
      };
      if (options?.idempotencyKey) {
        promptRequest['idempotencyKey'] = options.idempotencyKey;
      }
      if (inputAnnotations || typeof options?.submittedPrompt === 'string') {
        promptRequest['_meta'] = {
          ...(typeof options?.submittedPrompt === 'string'
            ? { 'qwen.submittedPrompt': options.submittedPrompt }
            : {}),
          ...(inputAnnotations ? { inputAnnotations } : {}),
        };
      }
      applyPromptOptions(promptRequest, text, options);
      options?.onAdmissionStarted?.();
      let accepted: PromptAdmission;
      try {
        const request = promptRequest as PromptRequest;
        accepted = await submitSessionPrompt(
          session,
          request,
          adapter ? options?.signal : undefined,
        );
      } catch (error) {
        publishStandaloneWorkingDirectoryError(session.sessionId, error);
        const definiteRejection = isDefinitelyRejectedPromptAdmission(error);
        if (definiteRejection) {
          await removeUploadedAttachments(session, uploaded.references);
        }
        if (
          sessionRef.current === session &&
          shouldRecordUserMessage &&
          !optimisticMessageAppended
        ) {
          appendLocalPromptMessage(
            store,
            text,
            displayedImages,
            displayedFiles,
            definiteRejection ? [] : uploaded.fileReferences,
            definiteRejection,
            inputAnnotations,
          );
        } else if (sessionRef.current === session && !definiteRejection) {
          syncOptimisticPromptFiles(
            store,
            optimisticBlockId,
            displayedFiles,
            uploaded.fileReferences,
          );
        }
        throw error;
      }
      const completion = accepted.completion?.then(
        () => ({ outcome: 'completed' as const, stopReason: 'end_turn' }),
        (error: unknown) =>
          isAbortError(error)
            ? { outcome: 'cancelled' as const, stopReason: 'cancelled' }
            : {
                outcome: 'failed' as const,
                error: {
                  message:
                    error instanceof Error ? error.message : String(error),
                },
              },
      );
      if (shouldAppendOptimisticMessage && !optimisticMessageAppended) {
        const appendedId = appendLocalPromptMessage(
          store,
          text,
          displayedImages,
          displayedFiles,
          uploaded.fileReferences,
          false,
          inputAnnotations,
        );
        if (onPromptAdmitted && appendedId) optimisticBlockId = appendedId;
      } else if (sessionRef.current === session) {
        syncOptimisticPromptFiles(
          store,
          optimisticBlockId,
          displayedFiles,
          uploaded.fileReferences,
        );
      }
      onPromptAdmitted?.(session, {
        promptId: accepted.promptId,
        label: text,
        ...(optimisticBlockId ? { blockId: optimisticBlockId } : {}),
      });
      if (options?.signal?.aborted) {
        try {
          const removal = await session.removePendingPrompt(accepted.promptId);
          if (removal.removed) {
            onPromptRemoved?.(session, accepted.promptId);
            await removeUploadedAttachments(session, uploaded.references);
            return { promptId: accepted.promptId, removedAfterAbort: true };
          }
        } catch (err) {
          console.warn(
            '[submitPrompt] removePendingPrompt failed after abort',
            err,
          );
          addNotice({
            severity: 'error',
            category: 'user_action',
            operation: 'send_prompt',
            code: 'daemon.send_prompt.pending_cleanup_failed',
            message:
              'Prompt was accepted after cancellation but could not be removed from the queue.',
            debugMessage: err instanceof Error ? err.message : String(err),
            recoverable: true,
          });
        }
      }
      registerAcceptedAttachmentSources(
        session,
        uploaded.references,
        uploaded.fileReferences,
        displayedFiles,
      );
      void completion?.then((settlement) => {
        if (
          onPromptSettled?.({
            sessionId: session.sessionId,
            promptId: accepted.promptId,
            originatorClientId: session.clientId,
            ...settlement,
          }) === false ||
          sessionRef.current !== session ||
          hasSessionActivePrompt()
        )
          return;
        flushTranscript();
        clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
        store.dispatch({
          type: 'assistant.done',
          reason: settlement.stopReason ?? 'error',
        });
        setPromptStatus('idle');
        if (settlement.outcome === 'failed') {
          dispatchActionError(
            addNotice,
            'Prompt failed',
            settlement.error.message,
            'send_prompt',
          );
        }
      });
      if (options?.signal?.aborted) {
        const err: unknown =
          options.signal.reason ?? new DOMException('Aborted', 'AbortError');
        if (typeof err === 'object' && err !== null) {
          (err as { admittedPromptId?: string }).admittedPromptId =
            accepted.promptId;
        }
        throw err;
      }
      return { promptId: accepted.promptId };
    },

    async sendDetachedPrompt(session, text, options) {
      // Admission-only dispatch to a session created for a first prompt whose
      // submitter navigated away during creation. Nothing here may write the
      // transcript store, prompt status, or connection: they belong to the
      // session the user navigated to. The daemon keeps the session and runs
      // the turn after this client detaches.
      try {
        const normalizedImages = normalizePromptImages(options?.images);
        const normalizedFiles = normalizePromptFiles(options?.files);
        const classification = discardsSlashCommandAttachments(
          session,
          text,
          normalizedImages.length > 0 || normalizedFiles.length > 0,
          undefined,
          // The detached client is owned by this dispatch; no session switch
          // can supersede it, and its command snapshot must never publish to
          // the current connection (the setConnection guard below stays
          // keyed on sessionRef).
          () => true,
        );
        const discardAttachments =
          typeof classification === 'boolean'
            ? classification
            : await classification;
        const uploaded = await promptContentWithUploadedAttachments(
          session,
          text,
          normalizedImages,
          normalizedFiles,
          discardAttachments,
          supportsAttachmentUpload(),
        );
        const inputAnnotations =
          options?.inputAnnotations && options.inputAnnotations.length > 0
            ? options.inputAnnotations
            : undefined;
        const promptRequest: Record<string, unknown> = {
          prompt: appendExtraPromptBlocks(
            uploaded.content,
            options?.extraBlocks,
          ),
          eventDetailMode: getEventDetailMode(),
        };
        if (options?.idempotencyKey) {
          promptRequest['idempotencyKey'] = options.idempotencyKey;
        }
        if (inputAnnotations || typeof options?.submittedPrompt === 'string') {
          promptRequest['_meta'] = {
            ...(typeof options?.submittedPrompt === 'string'
              ? { 'qwen.submittedPrompt': options.submittedPrompt }
              : {}),
            ...(inputAnnotations ? { inputAnnotations } : {}),
          };
        }
        applyPromptOptions(promptRequest, text, options);
        options?.onAdmissionStarted?.();
        let accepted: PromptAdmission;
        try {
          accepted = await submitSessionPrompt(
            session,
            promptRequest as PromptRequest,
            undefined,
            options?.beforeDetachedDispatch,
          );
        } catch (error) {
          if (isDefinitelyRejectedPromptAdmission(error)) {
            await removeUploadedAttachments(session, uploaded.references);
          }
          throw error;
        }
        options?.onAdmitted?.({ promptId: accepted.promptId });
        void accepted.completion?.catch((error: unknown) => {
          if (!isAbortError(error)) {
            console.warn(
              '[DaemonSessionActions] detached prompt failed:',
              error,
            );
          }
        });
        return { promptId: accepted.promptId };
      } finally {
        await detachIfUnclaimed(session, () =>
          session.detach().catch((error: unknown) => {
            console.warn(
              '[DaemonSessionActions] detach after detached prompt failed:',
              error,
            );
          }),
        );
      }
    },

    async cancel() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Cancel failed',
        'cancel_prompt',
      );
      const active = activePromptsRef.current.get(session.sessionId);
      active?.controller.abort();
      clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      const cancelGuard = active ? new AbortController() : undefined;
      if (cancelGuard) {
        activePromptsRef.current.set(session.sessionId, {
          controller: cancelGuard,
        });
      }
      try {
        await withActionTimeout(
          session.cancel({ cancelReason: 'user' }),
          'Cancel timed out',
        );
        if (
          cancelGuard &&
          sessionRef.current === session &&
          activePromptsRef.current.get(session.sessionId)?.controller ===
            cancelGuard &&
          getConnection().context?.recovery
        ) {
          void refreshSessionRecovery(session);
        }
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Cancel failed',
          error,
          'cancel_prompt',
        );
      } finally {
        if (
          cancelGuard &&
          activePromptsRef.current.get(session.sessionId)?.controller ===
            cancelGuard
        ) {
          activePromptsRef.current.delete(session.sessionId);
        }
        if (
          sessionRef.current?.sessionId === session.sessionId &&
          !hasSessionActivePrompt()
        ) {
          setPromptStatus('idle');
        }
      }
    },

    async retryNow() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Retry now failed',
        'retry_now',
      );
      try {
        return await withActionTimeout(
          session.retryNow(),
          'Retry now timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Retry now failed',
          error,
          'retry_now',
        );
      }
    },

    async refreshModels(beforeRefresh, options) {
      const session = sessionRef.current;
      const before = getConnection();
      const readOnly = options?.reloadProviders === false;
      const observeConfig = options?.observeConfig !== false;
      const priorModelMutation = modelMutationGeneration;
      const context = before.sessionContext;
      const client = session?.client ?? getClient?.();
      const isStandaloneDraft =
        !session &&
        !before.sessionId &&
        context?.kind === 'standalone' &&
        before.status === 'connected' &&
        Boolean(
          before.capabilities?.features.includes(
            STANDALONE_SESSION_OPTIONS_CAPABILITY,
          ),
        );
      if (client && isStandaloneDraft) {
        const isCurrentStandalone = (current = getConnection()) =>
          !sessionRef.current &&
          !current.sessionId &&
          current.sessionContext?.kind === 'standalone' &&
          current.status === 'connected' &&
          getClient?.() === client;
        let standaloneOptions: DaemonStandaloneSessionOptions;
        try {
          standaloneOptions = await withActionTimeout(
            client.getStandaloneSessionOptions(),
            'Reload models timed out',
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          setConnection((current) =>
            isCurrentStandalone(current)
              ? {
                  ...current,
                  standaloneSession: {
                    ...current.standaloneSession,
                    optionsError: message,
                  },
                }
              : current,
          );
          throw error;
        }
        if (!isCurrentStandalone()) return;
        const providerModelStatus = mapProviderStatus(standaloneOptions);
        const optionsError = extractStandaloneOptionsError(standaloneOptions);
        setConnection((current) => {
          if (!isCurrentStandalone(current)) return current;
          const nextStandalone = current.standaloneSession
            ? { ...current.standaloneSession }
            : {};
          if (optionsError) {
            nextStandalone.optionsError = optionsError;
          } else {
            delete nextStandalone.optionsError;
          }
          const hasStandaloneFields = Object.keys(nextStandalone).length > 0;
          const nextModels =
            providerModelStatus.models.length > 0 || !optionsError
              ? providerModelStatus.models
              : current.models;
          const nextCurrentModel =
            current.currentModel &&
            nextModels?.some((model) => model.id === current.currentModel)
              ? current.currentModel
              : (providerModelStatus.currentModel ??
                (optionsError ? current.currentModel : undefined));
          const nextContextWindow =
            nextModels?.find((model) => model.id === nextCurrentModel)
              ?.contextWindow ??
            providerModelStatus.contextWindow ??
            (optionsError ? current.contextWindow : undefined);
          return {
            ...current,
            standaloneSession: hasStandaloneFields ? nextStandalone : undefined,
            models: nextModels,
            currentModel: nextCurrentModel,
            currentMode: current.currentMode ?? providerModelStatus.currentMode,
            contextWindow: nextContextWindow,
          };
        });
        if (optionsError) {
          throw new Error(optionsError);
        }
        return;
      }
      const workspaceCwd =
        session?.workspaceCwd ??
        (context?.kind === 'workspace' ? context.cwd : before.workspaceCwd);
      if (
        !client ||
        !workspaceCwd ||
        before.status !== 'connected' ||
        (context && context.kind !== 'workspace')
      ) {
        throw new Error('Model refresh requires a connected workspace.');
      }
      const isConfigOwner = session ? captureConfigOwner(session) : undefined;
      const isCurrent = (current = getConnection()) =>
        sessionRef.current === session &&
        current.sessionId === before.sessionId &&
        sessionContextKey(current.sessionContext) ===
          sessionContextKey(context) &&
        current.workspaceCwd === before.workspaceCwd &&
        current.status === 'connected' &&
        (session ? session.client === client : getClient?.() === client) &&
        (!isConfigOwner || isConfigOwner(current)) &&
        (!readOnly ||
          (priorModelMutation === modelMutationGeneration &&
            current.currentModel === before.currentModel));
      const configOwner =
        readOnly && session ? captureConfigOwner(session) : undefined;
      const checkSubscriptionSelection = (models: typeof before.models) => {
        const selected = before.models?.find(
          (model) => model.id === before.currentModel,
        );
        if (
          selected?.authType === 'qwen-subscription' &&
          !models?.some((model) => model.id === before.currentModel)
        ) {
          throw new Error(
            `The selected model, ${selected.baseModelId ?? selected.label}, is no longer available. Run /model to choose another model.`,
          );
        }
      };
      await beforeRefresh?.({ workspaceCwd, sessionId: session?.sessionId });
      if (!isCurrent()) return;
      let readConfigSync: SessionConfigSync | undefined;
      let readConfigGeneration: number | undefined;
      let readConfigSequence: number | undefined;
      let readConfigEpoch: number | undefined;
      if (readOnly && session) {
        readConfigSync = getSessionConfigSync(sessionConfigGeneration, session);
        if (observeConfig) {
          // Invalidate older reconnect snapshots without starting a config write.
          observeSessionConfig(sessionConfigGeneration, session);
        } else {
          invalidateSessionConfigReads(sessionConfigGeneration, session);
        }
        readConfigGeneration = readConfigSync.generation;
        readConfigSequence = readConfigSync.readSequence;
        readConfigEpoch = readConfigSync.readEpoch;
      }
      const canApplyConfigRead = () =>
        !readOnly ||
        !readConfigSync ||
        (configOwner?.() === true &&
          readConfigSync.generation === readConfigGeneration &&
          readConfigSync.readSequence === readConfigSequence &&
          readConfigSync.readEpoch === readConfigEpoch &&
          readConfigSync.pendingWrites === 0);
      const workspace = client.workspaceByCwd(workspaceCwd);
      let modelCatalogWarning: string | undefined;
      if (!readOnly) {
        const reload = workspace.reloadModelProviders({
          clientId: session?.clientId,
          refreshModels: true,
        });
        // A config write would publish a second context read before the
        // provider catalog has been validated and block concurrent selection.
        const result = await (session
          ? withActionTimeout(reload, 'Reload models timed out')
          : reload);
        if (!isCurrent()) return;
        modelCatalogWarning = result.modelCatalogWarning;
        if (
          result.status !== 'applied' &&
          !(result.status === 'deferred' && !session)
        ) {
          throw new Error('Unable to reload model providers.');
        }
      }
      if (session) {
        const status = await session.context();
        if (!isCurrent() || !canApplyConfigRead()) return;
        const providers = await workspace.workspaceProviders();
        if (!isCurrent() || !canApplyConfigRead()) return;
        if (!providers.initialized) {
          throw new Error(
            providers.errors?.[0]?.error ??
              'Unable to read the refreshed model list.',
          );
        }
        const { refreshed, providerModels, applyUnavailable } =
          resolveSessionModelRefresh(
            status,
            session.sessionId,
            getConnection().context,
            providers,
            readOnly,
            modelCatalogWarning,
          );
        const models = refreshed
          ? {
              ...refreshed,
              models: mergeModelMetadata(refreshed.models, providerModels),
            }
          : { models: [] };
        const currentModel =
          readOnly ||
          models.models.some((model) => model.id === refreshed?.currentModel)
            ? refreshed?.currentModel
            : undefined;
        setConnection((current) =>
          !isCurrent(current) || !canApplyConfigRead()
            ? current
            : applyUnavailable
              ? applyUnavailable(current)
              : {
                  ...current,
                  providers,
                  models: models.models,
                  ...(readOnly && current.context
                    ? {
                        context: {
                          ...current.context,
                          state: {
                            ...current.context.state,
                            _meta: {
                              ...current.context.state._meta,
                              authType: status.state._meta?.['authType'],
                            },
                            models: status.state.models,
                          },
                        },
                      }
                    : {}),
                  contextWindow:
                    models.models.find(
                      (model) => model.id === current.currentModel,
                    )?.contextWindow ?? current.contextWindow,
                  ...((readOnly ||
                    (models.models.length === 0 &&
                      !providers.current?.authType)) &&
                  priorModelMutation === modelMutationGeneration
                    ? {
                        currentModel,
                        contextWindow:
                          models.models.find(
                            (model) => model.id === currentModel,
                          )?.contextWindow ??
                          (current.currentModel === currentModel
                            ? current.contextWindow
                            : undefined),
                        reasoning:
                          current.currentModel === currentModel
                            ? readOnly
                              ? (mapReasoningControls(
                                  status.state.configOptions,
                                ) ?? current.reasoning)
                              : current.reasoning
                            : undefined,
                      }
                    : {}),
                },
        );
        const nextModels = applyUnavailable ? providerModels : models.models;
        if (!readOnly && !modelCatalogWarning)
          checkSubscriptionSelection(nextModels);
      } else {
        const providers = await workspace.workspaceProviders();
        if (!isCurrent()) return;
        const {
          models,
          currentModel,
          policyModel,
          newSessionPolicy,
          contextWindow,
        } = mapProviderStatus(providers);
        const welcomeModel = policyModel ?? currentModel;
        const welcomeContextWindow =
          welcomeModel && welcomeModel !== currentModel
            ? (models.find((model) => model.id === welcomeModel)
                ?.contextWindow ?? contextWindow)
            : contextWindow;
        if (
          !providers.initialized ||
          (models.length === 0 &&
            providers.current?.authType &&
            !modelCatalogWarning &&
            !(readOnly && providers.current.authType === 'qwen-subscription'))
        ) {
          throw new Error(
            providers.errors?.[0]?.error ??
              'Unable to read the refreshed model list.',
          );
        }
        setConnection((current) =>
          isCurrent(current)
            ? {
                ...current,
                providers,
                models,
                newSessionPolicy,
                ...(readOnly
                  ? {
                      currentModel: providers.current?.authType
                        ? welcomeModel
                        : undefined,
                      contextWindow: providers.current?.authType
                        ? (welcomeContextWindow ??
                          (current.currentModel === welcomeModel
                            ? current.contextWindow
                            : undefined))
                        : undefined,
                    }
                  : {}),
              }
            : current,
        );
        if (!readOnly && !modelCatalogWarning)
          checkSubscriptionSelection(models);
      }
      if (modelCatalogWarning && isCurrent()) {
        const notice = session ? noticeForSession(session) : addNotice;
        notice({
          severity: 'warning',
          category: 'user_action',
          code: 'daemon.models.catalog_unavailable',
          message: modelCatalogWarning,
          recoverable: true,
        });
      }
    },

    async setModel(modelId) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set model failed',
        'switch_model',
      );
      const isOwner = captureConfigOwner(session);
      const beforeConnection = getConnection();
      const initialModel = beforeConnection.currentModel;
      const clearPendingChange = beginPendingModelTimelineChange(
        setConnection,
        isOwner,
        beforeConnection,
        session.sessionId,
        modelId,
      );
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.setModel(modelId),
          'Set model timed out',
          undefined,
          false,
        );
        if (!isOwner()) return result;
        const modelGeneration = isOwner()
          ? ++modelMutationGeneration
          : undefined;
        let expectedContextWindow: number | undefined;
        let hasExpectedContextWindow = false;
        let preservedLiveWindow = false;
        if (modelGeneration !== undefined) {
          setConnection((current) => {
            if (
              !isOwner(current) ||
              modelGeneration !== modelMutationGeneration
            ) {
              return current;
            }
            const selection = resolveModelSelectionWindow(
              current,
              modelId,
              initialModel,
            );
            preservedLiveWindow = selection.preservedLiveWindow;
            expectedContextWindow = selection.contextWindow;
            hasExpectedContextWindow = true;
            return {
              ...current,
              currentModel: modelId,
              contextWindow: selection.contextWindow,
              reasoning: undefined,
            };
          });
        }
        const configCurrent = beginSessionConfigRead(
          sessionConfigGeneration,
          session,
        );
        const context = await withActionTimeout(
          session.context(),
          'Refresh model context timed out',
        )
          .then((value) =>
            value.sessionId === session.sessionId ? value : undefined,
          )
          .catch(() => undefined);
        if (
          modelGeneration !== undefined &&
          sessionRef.current === session &&
          modelGeneration === modelMutationGeneration
        ) {
          setConnection((current) => {
            if (
              sessionRef.current !== session ||
              modelGeneration !== modelMutationGeneration ||
              current.currentModel !== modelId ||
              !isOwner(current) ||
              !configCurrent()
            ) {
              return current;
            }
            if (context?.unavailable) {
              return applyUnavailableSessionContext(current, context);
            }
            const nextContextWindow =
              hasExpectedContextWindow &&
              !preservedLiveWindow &&
              current.contextWindow === expectedContextWindow
                ? resolveModelContextWindow(
                    context,
                    modelId,
                    current.contextWindow,
                  )
                : current.contextWindow;
            return {
              ...current,
              ...(context
                ? applyConfigOptions(current, context.state.configOptions ?? [])
                : { workflowModeStatus: 'unknown' as const }),
              context: context
                ? {
                    ...context,
                    recovery: current.context
                      ? current.context.recovery
                      : context.recovery,
                  }
                : current.context,
              contextWindow: nextContextWindow,
              reasoning: context
                ? mapSessionContextReasoning(context)
                : undefined,
            };
          });
        }
        return result;
      } catch (error) {
        if (isOwner() && getConnection().workflowModeStatus !== undefined) {
          queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
            void reconcileSessionConfig(session, isOwner);
          });
        }
        throw dispatchActionError(
          addNotice,
          'Set model failed',
          error,
          'switch_model',
        );
      } finally {
        clearPendingChange();
      }
    },

    async setWorkflowMode(requested) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set Workflow mode failed',
        'set_workflow_mode',
      );
      const before = getConnection();
      if (
        before.status !== 'connected' ||
        before.workflowModeStatus !== 'ready' ||
        !before.workflowMode ||
        workflowWrites.has(
          getSessionConfigSync(sessionConfigGeneration, session),
        ) ||
        (requested && !before.workflowMode.available)
      ) {
        throw new Error('Workflow mode is not available for this session');
      }
      const isOwner = captureConfigOwner(session);
      const workflowState = getSessionConfigSync(
        sessionConfigGeneration,
        session,
      );
      workflowWrites.add(workflowState);
      const mutation = beginSessionConfigMutation(
        sessionConfigGeneration,
        session,
      );
      setConnection((current) =>
        isOwner(current) ? { ...current, workflowModePending: true } : current,
      );
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.setConfigOption('workflow_mode', requested ? 'on' : 'off'),
          'Workflow mode update was not confirmed',
          mutation,
          false,
        );
        if (result?.persisted !== true)
          throw new Error('Workflow mode update was not confirmed');
      } catch (error) {
        throw dispatchActionError(
          isOwner() ? addNotice : ignoreStaleNotice,
          'Workflow mode update was not confirmed',
          error,
          'set_workflow_mode',
        );
      } finally {
        mutation.finish();
        workflowWrites.delete(workflowState);
        if (isOwner()) {
          setConnection((current) =>
            isOwner(current)
              ? {
                  ...current,
                  workflowModePending: false,
                  workflowModeStatus: 'syncing',
                }
              : current,
          );
          queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
            void reconcileSessionConfig(session, isOwner);
          });
        }
      }
    },

    async setReasoningEffort(value, opts) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set reasoning effort failed',
        'set_reasoning_effort',
      );
      let completePersistedAction: (() => void) | undefined;
      const canPersist =
        opts?.persist === true ||
        opts?.persistIfUnset === true ||
        opts?.persistModelPreference === true;
      const persistedAction = canPersist
        ? new Promise<void>((resolve) => {
            completePersistedAction = resolve;
          })
        : undefined;
      if (persistedAction) pendingPersistedReasoningAction = persistedAction;

      const actionToken = ++reasoningActionToken;
      const beforeConnection = getConnection();
      const sourceModel = beforeConnection.currentModel;
      const sourceModelGeneration = modelMutationGeneration;
      const isOwner = captureConfigOwner(session);
      const clearPendingChange = beginPendingEffortTimelineChange(
        setConnection,
        isOwner,
        beforeConnection,
        session.sessionId,
        value,
      );
      const mutation = beginSessionConfigMutation(
        sessionConfigGeneration,
        session,
      );
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.setConfigOption('reasoning_effort', value, opts),
          'Set reasoning effort timed out',
          mutation,
          false,
        );
        const nextReasoning = mapReasoningControls(result.configOptions);
        const confirmed =
          value === 'none'
            ? nextReasoning?.enabled === false
            : value === 'default'
              ? nextReasoning !== undefined
              : nextReasoning?.enabled === true &&
                nextReasoning.effort === value;
        if (!confirmed || (opts?.persist && result.persisted !== true)) {
          throw new Error(
            `Daemon did not confirm reasoning effort ${JSON.stringify(value)}`,
          );
        }
        const current = getConnection();
        if (
          isOwner() &&
          mutation.isCurrent() &&
          sourceModelGeneration === modelMutationGeneration &&
          current.currentModel === sourceModel &&
          actionToken > appliedReasoningActionToken
        ) {
          appliedReasoningActionToken = actionToken;
          // Check freshness before enqueueing: our own readback can start
          // before React applies this update. Later observations enqueue after it.
          setConnection((current) => {
            if (
              !isOwner(current) ||
              sourceModelGeneration !== modelMutationGeneration ||
              current.currentModel !== sourceModel
            ) {
              return current;
            }
            const configOptions = result.configOptions;
            return {
              ...current,
              reasoning: nextReasoning,
              ...(canPersist &&
              result.persisted &&
              sourceModel &&
              nextReasoning &&
              current.models?.some((model) => model.id === sourceModel)
                ? {
                    models: current.models.map((model) =>
                      model.id === sourceModel
                        ? { ...model, reasoningPreview: nextReasoning }
                        : model,
                    ),
                  }
                : {}),
              providers:
                canPersist && result.persisted
                  ? withPersistedReasoningPreview(
                      current.providers,
                      sourceModel,
                      configOptions,
                    )
                  : current.providers,
              context: current.context
                ? {
                    ...current.context,
                    state: {
                      ...current.context.state,
                      configOptions: [
                        ...(current.context.state.configOptions ?? []).filter(
                          (item) =>
                            !item ||
                            typeof item !== 'object' ||
                            (item as { id?: unknown }).id !==
                              'reasoning_effort',
                        ),
                        ...configOptions.filter(
                          (item) =>
                            item &&
                            typeof item === 'object' &&
                            (item as { id?: unknown }).id ===
                              'reasoning_effort',
                        ),
                      ],
                    },
                  }
                : current.context,
            };
          });
        }
      } catch (error) {
        throw dispatchActionError(
          noticeForSession(session),
          'Set reasoning effort failed',
          error,
          'set_reasoning_effort',
        );
      } finally {
        clearPendingChange();
        mutation.finish();
        if (isOwner() && getConnection().workflowModeStatus !== undefined) {
          queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
            void reconcileSessionConfig(session, isOwner);
          });
        }
        completePersistedAction?.();
        if (pendingPersistedReasoningAction === persistedAction) {
          pendingPersistedReasoningAction = undefined;
        }
      }
    },

    async setApprovalMode(mode, opts) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set approval mode failed',
        'set_approval_mode',
      );
      const isOwner = captureConfigOwner(session);
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.client.setSessionApprovalMode(session.sessionId, mode, {
            persist: opts?.persist,
            clientId: session.clientId,
            ...(opts?.planMode !== undefined
              ? { planMode: opts.planMode }
              : {}),
          }),
          'Set approval mode timed out',
        );
        if (isOwner()) {
          setConnection((current) =>
            isOwner(current)
              ? {
                  ...current,
                  currentMode: result.mode || mode,
                  planExecutionMode:
                    result.mode === 'plan'
                      ? result.planExecutionMode
                      : undefined,
                }
              : current,
          );
        }
        return result;
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Set approval mode failed',
          error,
          'set_approval_mode',
        );
      }
    },

    async respondToPermission(requestId, response) {
      return submitPermissionResponse(requestId, response);
    },

    async submitPermission(requestId, optionId, answers) {
      const response: PermissionResponse =
        optionId !== undefined && optionId.length > 0
          ? {
              outcome: { outcome: 'selected' as const, optionId },
              ...(answers ? { answers } : {}),
            }
          : {
              outcome: { outcome: 'cancelled' as const },
              ...(answers ? { answers } : {}),
            };
      return submitPermissionResponse(requestId, response);
    },

    async heartbeat() {
      const session = sessionRef.current;
      if (!session || !heartbeatSupportedRef.current) return undefined;
      return withActionTimeout(session.heartbeat(), 'Heartbeat timed out');
    },

    async listSessions(options) {
      const session = sessionRef.current;
      if (!session) return [];
      try {
        if (getConnection().sessionContext?.kind === 'standalone') {
          return await withActionTimeout(
            session.client.listStandaloneSessions(options),
            'List sessions timed out',
          );
        }
        if (!session.workspaceCwd) return [];
        return await withActionTimeout(
          session.client.listWorkspaceSessions(session.workspaceCwd, options),
          'List sessions timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'List sessions failed',
          error,
          'list_sessions',
        );
      }
    },

    async loadSession(sessionId, options) {
      return startSessionSwitch(sessionId, 'load', options);
    },

    async prepareSessionLoad(sessionId, context) {
      const session = await loadDetachedSession(sessionId, context);
      return {
        session,
        discard: () =>
          detachIfUnclaimed(session, () =>
            session.detach({ keepalive: isPageHidden() }),
          ).catch(() => {}),
      };
    },

    async restoreWorktreeSession(sessionId, options) {
      return restoreDetachedWorktreeSession(sessionId, options.workspaceCwd);
    },

    async reloadSession(signal, options) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Reload session failed',
        'load_session',
      );
      return startSessionSwitch(
        session.sessionId,
        'load',
        {
          sessionContext:
            getConnection().sessionContext ??
            daemonClientSessionContext(session),
        },
        signal,
        options?.replaySource,
      );
    },

    async resumeSession(sessionId, options) {
      return startSessionSwitch(sessionId, 'resume', options);
    },

    async createSession(
      options?: Parameters<DaemonSessionActions['createSession']>[0],
    ) {
      let targetSessionContext: DaemonProductSessionContext | undefined;
      let publishStandaloneRecovery = false;
      const { trackCreate, armLateRetire } =
        createCreateTracker(beginSessionCreate);
      try {
        const pageHideErr = checkPageHidden();
        if (pageHideErr) throw pageHideErr;
        manualSessionClearRef.current = false;
        const currentConnection = getConnection();
        const connectionSessionIdAtStart = currentConnection.sessionId;
        const getWorkspaceSelectionKey = () => {
          const cwd = options?.getCurrentWorkspaceCwd?.();
          return sessionContextKey(
            cwd === undefined ? undefined : { kind: 'workspace', cwd },
          );
        };
        const workspaceSelectionAtStart = getWorkspaceSelectionKey();
        targetSessionContext = resolveActionSessionContext(
          options?.sessionContext,
          options?.workspaceCwd,
          currentConnection.error
            ? getDefaultSessionContext()
            : (currentConnection.sessionContext ?? getDefaultSessionContext()),
        );
        if (targetSessionContext?.kind === 'live') {
          throw new Error('Live session context does not support create');
        }
        if (
          targetSessionContext?.kind === 'standalone' &&
          (options?.sourceType !== undefined ||
            options?.worktree !== undefined ||
            options?.branch !== undefined)
        ) {
          throw new Error(
            'Standalone session creation does not support sourceType, worktree, or branch options',
          );
        }
        if (
          targetSessionContext?.kind !== 'standalone' &&
          targetSessionContext?.kind !== 'workspace' &&
          options?.modelServiceId !== undefined
        ) {
          throw new Error(
            'Per-call modelServiceId is only supported for standalone or workspace session creation',
          );
        }
        // Fold the initial approval mode into the create request so the daemon
        // applies it atomically at spawn (`POST /session` →
        // `spawnOrAttach({ approvalMode })`), avoiding a follow-up
        // `setApprovalMode` round-trip. Approval mode is fail-closed at spawn:
        // an application failure aborts creation (this call rejects) rather than
        // leaving the session in a different mode than the caller requested.
        const requestOverrides = buildCreateSessionOverrides(options);
        const session = sessionRef.current;
        const activeSession =
          session && getConnection().sessionId === session.sessionId
            ? session
            : undefined;
        const useWorkspaceAdapter =
          targetSessionContext?.kind === 'workspace' &&
          getSessionAdapter?.()?.supportsWorkspace;
        if (activeSession && !useWorkspaceAdapter) {
          if (targetSessionContext?.kind === 'standalone') {
            const nextClient = await trackCreate(
              createDetachedStandaloneSession(
                buildStandaloneCreateOverrides(options),
              ),
              (created) => created.detach(),
            );
            const standaloneHideErr = checkPageHidden(nextClient);
            if (standaloneHideErr) throw standaloneHideErr;
            persistStableClientId(nextClient.clientId, nextClient.sessionId);
            return nextClient.session;
          }
          const nextSession = await withActionTimeout(
            trackCreate(
              activeSession.client.createOrAttachSession({
                ...getCreateSessionRequest(),
                ...(targetSessionContext?.kind === 'workspace'
                  ? { workspaceCwd: targetSessionContext.cwd }
                  : {}),
                ...requestOverrides,
              }),
              (created) =>
                activeSession.client.detachSession(
                  created.sessionId,
                  created.clientId,
                ),
            ),
            'Create session timed out',
            resolveCreateWatchdogTimeoutMs(getConnection().capabilities),
          );
          const hideErr = checkPageHidden(nextSession);
          if (hideErr) throw hideErr;
          persistStableClientId(nextSession.clientId, nextSession.sessionId);
          return nextSession;
        }

        publishStandaloneRecovery = targetSessionContext?.kind === 'standalone';
        const trackedCreate = trackCreate(
          targetSessionContext?.kind === 'standalone'
            ? createDetachedStandaloneSession(
                buildStandaloneCreateOverrides(options),
              )
            : createDetachedSession(
                targetSessionContext?.kind === 'workspace'
                  ? targetSessionContext.cwd
                  : undefined,
                requestOverrides,
              ),
          (created) => created.detach(),
        );
        const nextSession =
          targetSessionContext?.kind === 'standalone'
            ? await trackedCreate
            : await withActionTimeout(
                trackedCreate,
                'Create session timed out',
                resolveCreateWatchdogTimeoutMs(getConnection().capabilities),
              );
        const hideErr = checkPageHidden(nextSession);
        if (hideErr) throw hideErr;
        if (activeSession) {
          persistStableClientId(nextSession.clientId, nextSession.sessionId);
          return nextSession.session;
        }
        const userMovedAway =
          (getConnection().sessionId !== connectionSessionIdAtStart ||
            getWorkspaceSelectionKey() !== workspaceSelectionAtStart ||
            (options?.sourceVersion !== undefined &&
              options.getCurrentSourceVersion?.() !== options.sourceVersion)) &&
          getConnection().sessionId !== nextSession.sessionId;
        if (manualSessionClearRef.current || userMovedAway) {
          if (options?.keepOnNavigation) {
            // A submitted prompt owns this session even though the user
            // navigated away: hand the client back unbound so the caller can
            // dispatch without hijacking the navigation. Binding here would
            // replace the session the user just opened.
            if (options.navigationOutcome) {
              options.navigationOutcome.bound = false;
            }
            return nextSession;
          }
          try {
            await withActionTimeout(
              nextSession.detach(),
              'Detach cleared session timed out',
            );
          } catch (error) {
            console.warn(
              '[DaemonSessionActions] detach after interrupted create failed:',
              error,
            );
          }
          throw new DOMException('Session creation interrupted', 'AbortError');
        }
        const createdSessionContext =
          targetSessionContext?.kind === 'standalone'
            ? targetSessionContext
            : daemonClientSessionContext(nextSession);
        if (!createdSessionContext) {
          throw new Error('The created session did not identify its workspace');
        }
        persistStableClientId(nextSession.clientId, nextSession.sessionId);
        if (options?.navigationOutcome?.retainAttachedSession) {
          firstPromptPreparations.set(nextSession, options.navigationOutcome);
        }
        sessionRef.current = nextSession;
        skipNextCleanupDetachSessionRef.current = nextSession;
        const freshPatch = resolveCreatedSessionFreshPatch(
          nextSession,
          markFreshEmptySession,
        );
        setConnection((current) => {
          const base =
            createdSessionContext.kind === 'workspace'
              ? current
              : getConnectionAfterSessionClear(
                  current,
                  current.sessionId,
                  false,
                );
          return {
            ...base,
            status: 'connected',
            sessionId: nextSession.sessionId,
            sessionContext: createdSessionContext,
            backgroundTurn: undefined,
            finishedBackgroundTurnId: undefined,
            backgroundTurnObservedAt: undefined,
            ...freshPatch,
            ...(nextSession.clientId ? { clientId: nextSession.clientId } : {}),
            workspaceCwd:
              createdSessionContext.kind === 'workspace'
                ? createdSessionContext.cwd
                : undefined,
            standaloneSession:
              createdSessionContext.kind === 'standalone'
                ? getStandaloneConnectionState(nextSession.session)
                : undefined,
            retainedWorktree: undefined,
            error: undefined,
            errorStatus: undefined,
            transcriptTooLarge: undefined,
            missingSession: false,
          };
        });
        return nextSession;
      } catch (error) {
        armLateRetire();
        if (
          publishStandaloneRecovery &&
          error instanceof DaemonStandaloneCreationOutcomeUnknownError
        ) {
          setConnection((current) => {
            const base = getConnectionAfterSessionClear(
              current,
              current.sessionId,
              false,
            );
            return {
              ...base,
              status: 'error',
              sessionId: error.sessionId,
              sessionContext: { kind: 'standalone' },
              workspaceCwd: undefined,
              standaloneSession: {
                creationRecovery: error.recovery,
                errorCode: getDaemonErrorCode(error.originalError),
              },
              error: error.message,
              errorStatus: extractHttpStatus(error.originalError),
              missingSession: false,
            };
          });
        }
        throw dispatchActionError(
          addNotice,
          `Create session failed${
            targetSessionContext?.kind === 'workspace'
              ? ` (workspace: ${targetSessionContext.cwd})`
              : ''
          }`,
          error,
          'create_session',
          isSessionLimitExceededError(error)
            ? { code: 'session_limit_exceeded' }
            : isModelAuthRequired(error)
              ? { code: 'model_auth_required' }
              : undefined,
        );
      }
    },

    async attachSession() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Attach session failed',
        'attach_session',
      );
      const loadPromise = startPendingSessionLoad(
        session.sessionId,
        'attach',
        getConnection().sessionContext,
      );
      const targetSessionContext = getConnection().sessionContext;
      setRestoreSessionContext(targetSessionContext);
      setAttachSessionNonce((nonce) => nonce + 1);
      return loadPromise;
    },

    async clearSession(options) {
      const session = sessionRef.current;
      const detach = async () => {
        if (!session) return;
        try {
          await withActionTimeout(
            session.detach({ keepalive: true }),
            'Clear session timed out',
          );
        } catch (error) {
          console.warn('[DaemonSessionActions] detach on clear failed:', error);
        }
      };
      let deferredDetach = false;
      manualSessionClearRef.current = true;
      if (session) onGeneratedUiInvalidated?.(session, 'cleared');
      if (pendingPersistedReasoningAction) {
        await pendingPersistedReasoningAction.catch(() => undefined);
      }
      if (sessionRef.current === session) {
        const refreshStandaloneOptions =
          getConnection().sessionContext?.kind === 'standalone';
        const activePrompt = session
          ? activePromptsRef.current.get(session.sessionId)
          : undefined;
        if (session && options?.preserveFirstPrompt) {
          deferredDetach = deferFirstPromptDetach(
            session,
            detach,
            activePrompt,
          );
        }
        clearActiveSessionState(deferredDetach ? activePrompt : undefined);
        sessionRef.current = undefined;
        abortEventStream();
        setConnection((current) =>
          getConnectionAfterSessionClear(
            current,
            session?.sessionId,
            undefined,
            options?.dropSessionContext === true,
          ),
        );
        if (refreshStandaloneOptions) {
          setRestoreSessionNonce((nonce) => nonce + 1);
        }
      }
      if (!deferredDetach) await detach();
    },

    async newSession() {
      if (getConnection().sessionContext?.kind === 'live') {
        throw dispatchActionError(
          addNotice,
          'Create session failed',
          new Error('Live session context does not support create'),
          'create_session',
        );
      }
      manualSessionClearRef.current = false;
      clearActiveSessionState();
      setConnection((current) => ({
        ...current,
        backgroundTurn: undefined,
        finishedBackgroundTurnId: undefined,
        backgroundTurnObservedAt: undefined,
        goalState: undefined,
        freshEmptySession: undefined,
        missingSession: false,
        error: undefined,
        errorStatus: undefined,
        transcriptTooLarge: undefined,
      }));
      setNewSessionNonce((nonce) => nonce + 1);
    },

    async releaseSession(sessionId) {
      try {
        const session = sessionRef.current;
        // The release dialog is reachable from the empty new-session screen,
        // where no session client exists yet. Fall back to the workspace
        // daemon client so the recovery action still frees the slot.
        const client = session?.client ?? getClient?.();
        if (!client) {
          throw new Error('Daemon session is not connected');
        }
        await withActionTimeout(
          client.closeSession(sessionId),
          'Release session timed out',
        );
        if (session) onGeneratedUiInvalidated?.(session, 'deleted', sessionId);
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Release session failed',
          error,
          'release_session',
        );
      }
    },

    async closeSession() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Close session failed',
        'close_session',
      );
      try {
        await withActionTimeout(session.close(), 'Close session timed out');
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Close session failed',
          error,
          'close_session',
        );
      }
    },

    async refreshCommands() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Refresh commands failed',
        'refresh_commands',
      );
      try {
        const status = await withActionTimeout(
          session.supportedCommands(),
          'Refresh commands timed out',
        );
        if (sessionRef.current === session) {
          const mapped = status.unavailable
            ? undefined
            : mapSupportedCommands(status);
          setConnection((current) => ({
            ...current,
            ...mapped,
            supportedCommands: status,
          }));
        }
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Refresh commands failed',
          error,
          'refresh_commands',
        );
      }
    },

    async getContext(opts) {
      const currentSession = sessionRef.current;
      if (!currentSession && opts?.silent) {
        throw new Error('Daemon session is not connected');
      }
      const session = requireSessionForAction(
        addNotice,
        currentSession,
        'Load context failed',
        'load_context',
      );
      const configCurrent = beginSessionConfigRead(
        sessionConfigGeneration,
        session,
      );
      const isOwner = captureConfigOwner(session);
      const { models, contextWindow: beforeContextWindow } = getConnection();
      try {
        const context = await withActionTimeout(
          dedup.fetchSessionContextDeduped(session, opts?.silent),
          'Load context timed out',
        );
        setConnection((current) => {
          if (!isOwner(current) || !configCurrent()) {
            return current;
          }
          if (context.sessionId !== session.sessionId)
            return { ...current, workflowModeStatus: 'unknown' };
          if (context.unavailable) {
            return applyUnavailableSessionContext(current, context);
          }
          const currentMode = getModeFromSessionContext(context);
          const modelUpdate = resolveSessionContextModelUpdate(
            current,
            context,
            models,
            beforeContextWindow,
          );
          return {
            ...applyConfigOptions(current, context.state.configOptions ?? []),
            context: {
              ...context,
              recovery: current.context
                ? current.context.recovery
                : context.recovery,
            },
            currentMode: currentMode ?? current.currentMode,
            planExecutionMode:
              currentMode !== undefined
                ? getPlanExecutionMode(context)
                : current.planExecutionMode,
            ...modelUpdate,
            reasoning: mapSessionContextReasoning(context),
          };
        });
        return context;
      } catch (error) {
        setConnection((current) =>
          isOwner(current) && configCurrent()
            ? { ...current, workflowModeStatus: 'unknown' }
            : current,
        );
        if (opts?.silent && isTransientSessionReadError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Load context failed',
          error,
          'load_context',
        );
      }
    },

    async getContextUsage(opts) {
      // Mirrors getStats: a missing session rethrows raw without a notice.
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      const before = getConnection();
      const modelGeneration = modelMutationGeneration;
      const { syncCounters, syncContextWindow, ...requestOptions } = opts ?? {};
      try {
        const snapshot = await withActionTimeout(
          session.contextUsage(opts ? requestOptions : undefined),
          'Load context usage timed out',
        );
        if (
          (syncCounters || syncContextWindow === true) &&
          snapshot.sessionId === session.sessionId &&
          snapshot.usage.contextWindowSize > 0
        ) {
          setConnection((current) =>
            sessionRef.current === session &&
            current.sessionId === session.sessionId &&
            current.workspaceCwd === before.workspaceCwd &&
            current.status === 'connected' &&
            !current.loadingTranscript &&
            !current.catchingUp &&
            modelMutationGeneration === modelGeneration &&
            current.currentModel === before.currentModel &&
            current.tokenCount === before.tokenCount &&
            current.contextWindow === before.contextWindow &&
            current.tokenUsage === before.tokenUsage
              ? reconcileContextUsageSnapshot(
                  current,
                  snapshot,
                  syncCounters,
                  syncContextWindow,
                )
              : current,
          );
        }
        return snapshot;
      } catch (error) {
        // Opt-in silence for surfaces that re-collect automatically (the
        // context panel): notifying there would stack identical notices for
        // as long as the session is down. User-initiated callers keep the
        // attributed notice and the suppressed duplicate toast.
        if (opts?.silent && isTransientSessionReadError(error)) {
          throw error;
        }
        // Route through noticeForSession so the dedupe registry stays
        // session-scoped, and only register dedupe keys while this session is
        // still live, so a stale in-flight failure neither toasts for a
        // session the user left nor suppresses the current session's notice.
        const live = sessionRef.current === session;
        throw dispatchActionError(
          noticeForSession(session),
          'Load context usage failed',
          error,
          'load_context_usage',
          opts?.silent && live
            ? {
                dispatchedNoticeKeys: silentHardFailureNoticeKeys,
                noticeOnceKey: getActionErrorNoticeKey(
                  'load_context_usage',
                  error,
                ),
              }
            : undefined,
        );
      }
    },

    async renameSession(displayName) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Rename session failed',
        'rename_session',
      );
      try {
        return await withActionTimeout(
          session.updateMetadata({ displayName }),
          'Rename session timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Rename session failed',
          error,
          'rename_session',
        );
      }
    },

    async bindSessionPr(pr) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Bind PR failed',
        'bind_session_pr',
      );
      try {
        return await withActionTimeout(
          session.updateMetadata({ pr }),
          'Bind PR timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Bind PR failed',
          error,
          'bind_session_pr',
        );
      }
    },

    async unbindSessionPr(unbindPr) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Unbind PR failed',
        'unbind_session_pr',
      );
      try {
        return await withActionTimeout(
          session.updateMetadata({ unbindPr }),
          'Unbind PR timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Unbind PR failed',
          error,
          'unbind_session_pr',
        );
      }
    },

    async recapSession(options?: {
      trigger?: 'automatic';
    }): Promise<DaemonSessionRecapResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Recap session failed',
        'recap_session',
      );
      try {
        return await withActionTimeout(
          session.recap(options),
          'Recap session timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Recap session failed',
          error,
          'recap_session',
        );
      }
    },

    async rateAssistantTurn(promptId, rating) {
      const session = sessionRef.current;
      if (!session) return;
      try {
        await withActionTimeout(
          session.rateSessionTurn(promptId, rating),
          'Assistant feedback telemetry timed out',
        );
      } catch (error) {
        console.warn('[web-shell] assistant feedback telemetry failed:', error);
      }
    },

    async *generateSessionContent(
      prompt: string,
      opts?: { signal?: AbortSignal },
    ): AsyncGenerator<DaemonSessionGenerationEvent> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Generate content failed',
        'generate_session_content',
      );
      yield* session.generateContent(prompt, opts);
    },

    async getRewindSnapshots(opts?: { silent?: boolean }): Promise<{
      snapshots: DaemonRewindSnapshotInfo[];
    }> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Load rewind snapshots failed',
        'rewind_snapshots',
      );
      try {
        return await withActionTimeout(
          session.getRewindSnapshots(),
          'Load rewind snapshots timed out',
        );
      } catch (error) {
        if (opts?.silent) throw error;
        throw dispatchActionError(
          addNotice,
          'Load rewind snapshots failed',
          error,
          'rewind_snapshots',
        );
      }
    },

    async rewindSession(
      promptId: string,
      opts?: { rewindFiles?: boolean; silent?: boolean },
    ): Promise<DaemonRewindResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Rewind session failed',
        'rewind_session',
      );
      try {
        const result = await withActionTimeout(
          session.rewind(promptId, opts),
          'Rewind session timed out',
        );
        onGeneratedUiInvalidated?.(session, 'rewound');
        return result;
      } catch (error) {
        if (opts?.silent) throw error;
        throw dispatchActionError(
          addNotice,
          'Rewind session failed',
          error,
          'rewind_session',
        );
      }
    },

    async *btwSessionStream(
      question: string,
      opts?: { signal?: AbortSignal },
    ): AsyncGenerator<{ type: 'answer' | 'done'; answer: string }> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Side question failed',
        'btw_session',
      );
      let code: string | undefined;
      try {
        if (
          getConnection().capabilities?.features?.includes(
            'session_btw_stream',
          ) !== true
        ) {
          const result = await withActionTimeout(
            session.btw(question, opts),
            'Side question timed out',
          );
          yield {
            type: 'done',
            answer: result.answer ?? '',
          };
          return;
        }
        for await (const event of session.btwStream(question, opts)) {
          if (event.type === 'error') {
            code = event.code;
            throw new Error(event.message);
          }
          yield { type: event.type, answer: event.answer };
          if (event.type === 'done') return;
        }
        throw new Error('Side question stream ended before completion');
      } catch (error) {
        if (opts?.signal?.aborted || isAbortError(error)) throw error;
        throw dispatchActionError(
          addNotice,
          'Side question failed',
          error,
          'btw_session',
          { code: code ?? getDaemonErrorCode(error) },
        );
      }
    },

    async btwSession(
      question: string,
      opts?: { signal?: AbortSignal },
    ): Promise<DaemonSessionBtwResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Side question failed',
        'btw_session',
      );
      try {
        return await withActionTimeout(
          session.btw(question, opts),
          'Side question timed out',
        );
      } catch (error) {
        if (opts?.signal?.aborted || isAbortError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Side question failed',
          error,
          'btw_session',
        );
      }
    },

    async preparePastedImage(image, { sessionId, signal, onProgress }) {
      const session = sessionRef.current;
      if (!session || session.sessionId !== sessionId)
        throw new DOMException('Attachment session changed', 'AbortError');
      if (
        typeof session.uploadAttachment !== 'function' ||
        !getConnection().capabilities?.features.includes('session_attachments')
      ) {
        return undefined;
      }
      const mimeType = image.media_type || image.mimeType || image.mediaType;
      if (!mimeType || mimeType === 'image/*') return undefined;
      const data = daemonPromptImageToBlob(image);
      let reference: DaemonSessionAttachmentReference;
      try {
        reference = await session.uploadAttachment(
          data,
          imageAttachmentName(mimeType),
          imageAttachmentMimeType(mimeType),
          signal,
          (bytes) => onProgress(bytes / data.size),
        );
      } catch (error) {
        if (
          !signal.aborted &&
          sessionRef.current === session &&
          extractHttpStatus(error) === 404
        ) {
          return undefined;
        }
        throw error;
      }
      if (sessionRef.current !== session) {
        await removeUploadedAttachments(session, [reference]);
        throw new DOMException('Attachment session changed', 'AbortError');
      }
      return { session, reference };
    },

    async uploadAttachment(attachment, opts) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Attachment upload failed',
        'send_prompt',
      );
      if (opts?.sessionId && opts.sessionId !== session.sessionId) {
        throw new Error('Attachment session changed');
      }
      clearFreshEmptySession?.(session);
      const mimeType =
        attachment.mimeType ??
        attachment.mediaType ??
        attachment.media_type ??
        ('name' in attachment ? 'application/octet-stream' : 'image/*');
      attachmentClient = session.client;
      attachmentSessionId = session.sessionId;
      attachmentClientId = session.clientId;
      if ('name' in attachment) {
        return await session.uploadAttachment(
          attachment.data ??
            new Blob([attachment.text ?? ''], { type: mimeType }),
          attachment.name,
          mimeType,
          opts?.signal,
        );
      }
      opts?.signal?.throwIfAborted();
      const prepared = takePastedImageAttachment(attachment, session);
      if (prepared) return prepared;
      return await session.uploadAttachment(
        daemonPromptImageToBlob(attachment),
        imageAttachmentName(mimeType),
        imageAttachmentMimeType(mimeType),
        opts?.signal,
      );
    },

    async readAttachment(attachmentId) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Attachment preview failed',
        'read_attachment',
      );
      return await session.readAttachment(attachmentId);
    },

    async listAttachments() {
      // Background panel refresh: failures are swallowed by the caller, so a
      // missing or unreachable session must never surface a user-facing notice.
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return await dedup.fetchSessionAttachmentsDeduped(session);
    },

    async removeAttachment(attachmentId, opts) {
      const session = sessionRef.current;
      const sessionId = opts?.sessionId ?? session?.sessionId;
      const client = session?.client ?? attachmentClient;
      if (!sessionId || !client) {
        throw dispatchActionError(
          addNotice,
          'Attachment removal failed',
          new Error('Daemon session is not connected'),
          'remove_attachment',
        );
      }
      if (sessionId === session?.sessionId) {
        return await session.removeAttachment(attachmentId);
      }
      const clientId =
        getPersistedClientId(sessionId) ??
        (attachmentSessionId === sessionId ? attachmentClientId : undefined);
      try {
        return clientId
          ? await client.removeSessionAttachment(sessionId, attachmentId, {
              clientId,
            })
          : await client.removeSessionAttachment(sessionId, attachmentId);
      } catch (error) {
        if (!clientId || !isInvalidClientIdError(error)) throw error;
        return await client.removeSessionAttachment(sessionId, attachmentId);
      }
    },

    async enqueueMidTurnMessage(
      message: string,
      opts?: {
        signal?: AbortSignal;
        messageId?: string;
        content?: PromptContentBlock[];
        promptLinkId?: string;
        promptLinkEdited?: boolean;
        onAdmissionStarted?: () => void;
      },
    ): Promise<DaemonMidTurnMessageResult> {
      // Calls without an id are the old-daemon compatibility path and fall back
      // locally. With a stable id, transport failure is ambiguous (the POST may
      // already have committed), so let the caller reconcile instead of
      // reporting a false rejection.
      const session = sessionRef.current;
      if (!session) return { accepted: false };
      clearFreshEmptySession?.(session);
      try {
        const { onAdmissionStarted, ...requestOptions } = opts ?? {};
        onAdmissionStarted?.();
        return await session.enqueueMidTurnMessage(message, {
          ...requestOptions,
          eventDetailMode: getEventDetailMode(),
        });
      } catch (err) {
        if (opts?.messageId) throw err;
        // An abort is the designed settle-time cancel (the message stays in the
        // browser queue for the next turn), not a failure — stay silent. Any
        // OTHER error (daemon down, 4xx/5xx, network, timeout) silently disables
        // mid-turn drain for every client, so surface it at debug for DevTools
        // without raising a user-facing notice.
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          console.debug(
            '[enqueueMidTurnMessage] legacy push failed; kept for next turn',
            err,
          );
        }
        return { accepted: false };
      }
    },

    async removeMidTurnMessage(
      messageId: string,
      opts,
    ): Promise<DaemonRemoveMidTurnMessageResult> {
      const session = sessionRef.current;
      if (!session) return { removed: false };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        // Authenticate against the target session when editing a row restored
        // after a session switch.
        const targetClientId =
          getPersistedClientId(opts.sessionId) ?? session.clientId;
        return await session.client.removeMidTurnMessage(
          opts.sessionId,
          messageId,
          {
            ...(targetClientId ? { clientId: targetClientId } : {}),
          },
        );
      }
      return await session.removeMidTurnMessage(messageId);
    },

    async sendMidTurnMessagesNow(
      opts,
    ): Promise<DaemonSendMidTurnMessagesNowResult> {
      const session = sessionRef.current;
      if (!session) return { requested: false };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        // Authenticate against the target session, like removals of rows
        // restored after a session switch.
        const targetClientId =
          getPersistedClientId(opts.sessionId) ?? session.clientId;
        return await session.client.sendMidTurnMessagesNow(opts.sessionId, {
          ...(targetClientId ? { clientId: targetClientId } : {}),
        });
      }
      return await session.sendMidTurnMessagesNow();
    },

    async reorderMidTurnMessages(
      messageId,
      targetId,
      position,
      opts,
    ): Promise<DaemonReorderMidTurnMessagesResult> {
      const session = sessionRef.current;
      if (
        !session ||
        (opts?.sessionId !== undefined && session.sessionId !== opts.sessionId)
      ) {
        return { reordered: false };
      }
      return await session.reorderMidTurnMessages(
        messageId,
        targetId,
        position,
      );
    },

    async getMidTurnMessages(opts?: {
      signal?: AbortSignal;
    }): Promise<DaemonMidTurnMessagesResult | undefined> {
      // Best-effort and silent, like `enqueueMidTurnMessage`: reconciliation
      // is a bookkeeping recovery aid (page refresh / missed echo), not a
      // user-initiated action. `undefined` means callers preserve their
      // current state because delivery is unknown.
      const session = sessionRef.current;
      if (!session) return undefined;
      try {
        return await dedup.fetchSessionMidTurnMessagesDeduped(session, opts);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          console.debug(
            '[getMidTurnMessages] reconciliation query failed; keeping current state',
            err,
          );
        }
        return undefined;
      }
    },

    async getPendingPrompts(opts) {
      const session = sessionRef.current;
      if (!session)
        return { pendingPrompts: [] as DaemonPendingPromptSummary[] };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        throw new Error('Session changed before pending prompts refresh');
      }
      return await session.getPendingPrompts();
    },

    async removePendingPrompt(promptId: string, opts) {
      const session = sessionRef.current;
      if (!session) return { removed: false };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        const result = await session.client.removePendingPrompt(
          opts.sessionId,
          promptId,
        );
        if (result.removed) {
          onPromptRemoved?.(session, promptId, opts.sessionId);
        }
        return result;
      }
      const result = await session.removePendingPrompt(promptId);
      if (result.removed) onPromptRemoved?.(session, promptId);
      return result;
    },

    async sendShellCommand(command: string) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Shell command failed',
        'send_shell_command',
      );
      const shellKey = getNextShellPromptKey(session.sessionId);
      const executionId = randomUUID();
      clearFreshEmptySession?.(session);
      setPromptStatus('waiting');
      const ctrl = new AbortController();
      activePromptsRef.current.set(shellKey, {
        controller: ctrl,
        command,
        executionId,
      });
      try {
        return await session.shellCommand(command, ctrl.signal, executionId);
      } catch (error) {
        if (ctrl.signal.aborted) {
          return {
            exitCode: null,
            output: '',
            aborted: true,
            timedOut: false,
          };
        }
        publishStandaloneWorkingDirectoryError(session.sessionId, error);
        throw dispatchActionError(
          addNotice,
          'Shell command failed',
          error,
          'send_shell_command',
        );
      } finally {
        if (activePromptsRef.current.get(shellKey)?.controller === ctrl) {
          activePromptsRef.current.delete(shellKey);
        }
        if (
          sessionRef.current?.sessionId === session.sessionId &&
          !hasSessionActivePrompt()
        ) {
          setPromptStatus('idle');
        }
      }
    },

    cancelShellCommand: (command?: string, executionId?: string) =>
      cancelActiveShellCommand(
        activePromptsRef.current,
        sessionRef.current?.sessionId,
        command,
        executionId,
      ),

    async getTasks(opts) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      try {
        return await withActionTimeout(
          dedup.fetchSessionTasksDeduped(session, opts),
          'Get tasks timed out',
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'Daemon session is not connected'
        ) {
          throw error;
        }
        if (opts?.silent && isTransientActionError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Get tasks failed',
          error,
          'load_tasks',
          opts?.silent
            ? {
                dispatchedNoticeKeys: silentHardFailureNoticeKeys,
                noticeOnceKey: getActionErrorNoticeKey('load_tasks', error),
              }
            : undefined,
        );
      }
    },

    async getTaskRuntime(taskId, options) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      // Polled by an open detail panel; a transient failure is rendered
      // inline there, so this must not raise a notice on every tick.
      return await withActionTimeout(
        options
          ? session.taskRuntime(taskId, options)
          : session.taskRuntime(taskId),
        'Get task runtime timed out',
      );
    },

    async getWorkflowTasks(opts) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      try {
        return await withActionTimeout(
          dedup.fetchSessionWorkflowTasksDeduped(session, opts?.forceRefresh),
          'Get tasks timed out',
        );
      } catch (error) {
        if (opts?.isCurrent?.() === false) throw error;
        if (
          error instanceof Error &&
          error.message === 'Daemon session is not connected'
        ) {
          throw error;
        }
        if (opts?.silent && isTransientActionError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Get tasks failed',
          error,
          'load_tasks',
          opts?.silent
            ? {
                dispatchedNoticeKeys: silentHardFailureNoticeKeys,
                noticeOnceKey: getActionErrorNoticeKey('load_tasks', error),
              }
            : undefined,
        );
      }
    },

    async cancelTask(
      taskId: string,
      kind: DaemonSessionCancelableTaskKind,
      source?: 'cron' | 'wakeup',
      expectedSessionId?: string,
    ) {
      if (
        expectedSessionId !== undefined &&
        sessionRef.current?.sessionId !== expectedSessionId
      ) {
        return { cancelled: false };
      }
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Cancel task failed',
        'cancel_task',
      );
      try {
        return await withActionTimeout(
          session.cancelTask(taskId, kind, source),
          'Cancel task timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Cancel task failed',
          error,
          'cancel_task',
        );
      }
    },

    async retryVideoDownload(sessionId, taskId) {
      const session = sessionRef.current;
      if (!session || session.sessionId !== sessionId)
        return { retried: false };
      return withActionTimeout(
        session.retryVideoDownload(taskId),
        'Video download retry timed out',
      );
    },
    async controlWorkflowTask(
      taskId: string,
      action: 'pause' | 'resume' | 'retry' | 'rerun' | 'delete-history',
      expectedSessionId?: string,
    ) {
      if (
        expectedSessionId !== undefined &&
        sessionRef.current?.sessionId !== expectedSessionId
      ) {
        return { changed: false };
      }
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Control workflow failed',
        'control_workflow',
      );
      try {
        return await withActionTimeout(
          session.controlWorkflowTask(taskId, action),
          'Control workflow timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          noticeForSession(session),
          'Control workflow failed',
          error,
          'control_workflow',
        );
      }
    },

    ...createWorkflowSaveActions(sessionRef, getConnection, () =>
      actions.refreshCommands(),
    ),

    async runSavedWorkflow(name, args, budget, expectedSessionId) {
      if (
        expectedSessionId !== undefined &&
        sessionRef.current?.sessionId !== expectedSessionId
      ) {
        return { started: false };
      }
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Run saved workflow failed',
        'run_saved_workflow',
      );
      try {
        const commands = getConnection().supportedCommands;
        const { changed, ...result } = await withActionTimeout(
          startSavedWorkflow(session, commands, name, args, budget),
          'Run saved workflow timed out',
        );
        return { started: changed, ...result };
      } catch (error) {
        const kind = classifyWorkflowStartError(error);
        const message =
          kind === 'startTimeout' || kind === 'startUnknown'
            ? 'Could not confirm the start. Refresh and check Running and History before starting again.'
            : 'Run saved workflow failed';
        throw dispatchActionError(
          savedWorkflowNotice(noticeForSession(session), message, kind),
          message,
          error,
          'run_saved_workflow',
        );
      }
    },

    async readSavedWorkflow(name: string) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Read saved workflow failed',
        'read_saved_workflow',
      );
      try {
        const status = await withActionTimeout(
          session.savedWorkflow(name),
          'Read saved workflow timed out',
        );
        return status.workflow;
      } catch (error) {
        throw dispatchActionError(
          savedWorkflowNotice(
            noticeForSession(session),
            'Read saved workflow failed',
          ),
          'Read saved workflow failed',
          error,
          'read_saved_workflow',
        );
      }
    },

    async clearGoal() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Clear goal failed',
        'clear_goal',
      );
      try {
        return await withActionTimeout(
          session.clearGoal(),
          'Clear goal timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Clear goal failed',
          error,
          'clear_goal',
        );
      }
    },

    async getGoal() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Load goal failed',
        'load_goal',
      );
      // A read the daemon answered while goal-less can resolve after a
      // concurrent create; its bare-null snapshot carries no `clearedGoal`
      // tombstone, so reconciling it would wipe the new goal. Stamp the read
      // with the goal observed at issue time: a bare-null response may only
      // clear the goal it actually observed.
      const observedGoalId = getConnection().goalState?.goal?.goalId;
      try {
        const response = await withActionTimeout(
          session.goal(),
          'Load goal timed out',
        );
        setConnection((current) => {
          if (current.sessionId !== session.sessionId) return current;
          const goalState = selectGoalStateFromRead(
            current.goalState,
            response.snapshot,
            observedGoalId,
          );
          const goalReadOnly = response.readOnly === true ? true : undefined;
          if (
            goalState === current.goalState &&
            goalReadOnly === current.goalReadOnly
          )
            return current;
          return { ...current, goalState, goalReadOnly };
        });
        return response;
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Load goal failed',
          error,
          'load_goal',
        );
      }
    },

    ...createGoalStageSessionActions(sessionRef),
    ...createTeamSessionActions(sessionRef),
    ...createSwarmSessionActions(sessionRef),

    applyGoalSnapshot(sessionId: string, snapshot: GoalSnapshotV2) {
      setConnection((current) =>
        current.sessionId === sessionId
          ? {
              ...current,
              goalState: selectGoalState(current.goalState, snapshot),
            }
          : current,
      );
    },

    async controlGoal(request: GoalControlRequest) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Control goal failed',
        'control_goal',
      );
      clearFreshEmptySession?.(session);
      try {
        const response = await withActionTimeout(
          session.controlGoal(request),
          'Control goal timed out',
        );
        setConnection((current) =>
          current.sessionId === session.sessionId
            ? {
                ...current,
                goalState: selectGoalState(
                  current.goalState,
                  response.snapshot,
                ),
              }
            : current,
        );
        return response;
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Control goal failed',
          error,
          'control_goal',
        );
      }
    },

    async getStats() {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      try {
        return await withActionTimeout(
          dedup.fetchSessionStatsFromSessionDeduped(session),
          'Load stats timed out',
        );
      } catch (error) {
        if (isDaemonSessionDisconnectedError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Load stats failed',
          error,
          'load_stats',
        );
      }
    },

    async listSources(options) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(
        dedup.fetchSessionSourcesDeduped(session, options?.includeSessions),
        'Load sources timed out',
      );
    },

    async upsertSource(source) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      clearFreshEmptySession?.(session);
      return withActionTimeout(
        session.upsertSource(source),
        'Add source timed out',
      );
    },

    async removeSource(sourceId) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(
        session.removeSource(sourceId),
        'Remove source timed out',
      );
    },

    async loadArtifacts(): Promise<DaemonSessionArtifactsEnvelope> {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(
        dedup.fetchSessionArtifactsDeduped(session),
        'Load artifacts timed out',
      );
    },

    async addArtifact(
      artifact: DaemonSessionArtifactInput,
    ): Promise<DaemonSessionArtifactMutationResult> {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      clearFreshEmptySession?.(session);
      return withActionTimeout(
        session.addArtifact(artifact),
        'Add artifact timed out',
      );
    },

    async respondToGlobalPermission(
      requestId: string,
      response: PermissionResponse,
    ): Promise<boolean> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Global permission response failed',
        'submit_permission',
      );
      try {
        return await withActionTimeout(
          session.client.respondToPermission(requestId, response),
          'Global permission response timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Global permission response failed',
          error,
          'submit_permission',
        );
      }
    },

    async branchSession(options: DaemonBranchSessionRequest = {}) {
      if (branchInFlight) {
        throw new DOMException(
          'A branch request is already in progress',
          'InvalidStateError',
        );
      }
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Branch session failed',
        'branch_session',
      );
      const sourceSessionId = session.sessionId;
      const loadGeneration = pendingSessionLoadIdRef.current;
      branchInFlight = true;
      try {
        const branchRequest = session.client.branchSession(
          sourceSessionId,
          options,
          session.clientId,
        );
        const result = await branchRequest;
        const switchStarted =
          sessionRef.current === session &&
          pendingSessionLoadIdRef.current === loadGeneration;
        const restored =
          !('atRecordId' in options) ||
          options.atRecordId === undefined ||
          ('worktree' in options && options.worktree !== undefined)
            ? (result as DaemonBranchedSession)
            : undefined;
        let switchCompleted: Promise<boolean> | undefined;
        if (switchStarted) {
          if (restored?.clientId) {
            persistStableClientId(restored.clientId, restored.sessionId);
          }
          switchCompleted = startSessionSwitch(result.sessionId, 'load', {
            displayNameHint: result.displayName,
            failureAction: 'Branch session failed',
            failureOperation: 'branch_session',
          })
            .then(() => true)
            .catch((switchError: unknown) => {
              if (restored?.clientId) {
                void session.client
                  .detachSession(restored.sessionId, restored.clientId)
                  .catch(() => undefined);
              }
              if (isAbortError(switchError)) return false;
              dispatchActionError(
                addNotice,
                'Branch session failed',
                switchError,
                'branch_session',
                isSystemOverloadedError(switchError)
                  ? { code: 'system_overloaded' }
                  : undefined,
              );
              return false;
            });
        } else if (restored?.clientId) {
          void session.client
            .detachSession(restored.sessionId, restored.clientId)
            .catch(() => undefined);
        }
        return {
          sessionId: result.sessionId,
          displayName: result.displayName,
          switchStarted,
          ...(switchCompleted ? { switchCompleted } : {}),
          ...(result.sourceWarnings?.length
            ? { sourceWarnings: result.sourceWarnings }
            : {}),
        };
      } catch (error) {
        if (
          isStaleBranchPointError(error) ||
          (error instanceof DaemonHttpError &&
            (error.body as { code?: unknown } | null)?.code ===
              'branch_worktree_activation_failed')
        ) {
          throw markNoticeDispatched(error);
        }
        throw dispatchActionError(
          addNotice,
          'Branch session failed',
          error,
          'branch_session',
          isSystemOverloadedError(error)
            ? { code: 'system_overloaded' }
            : undefined,
        );
      } finally {
        branchInFlight = false;
      }
    },

    async createWorktreeBranch(name: string) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Create worktree branch failed',
        'create_worktree_branch',
      );
      try {
        return await withActionTimeout(
          session.client.createWorktreeBranch(session.sessionId, name, {
            workspaceCwd: session.workspaceCwd,
          }),
          'Create worktree branch timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Create worktree branch failed',
          error,
          'create_worktree_branch',
        );
      }
    },

    async handoffWorktree(to: 'local' | 'worktree') {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Worktree handoff failed',
        'handoff_worktree',
      );
      try {
        return await withActionTimeout(
          session.client.handoffWorktreeSession(session.sessionId, to, {
            workspaceCwd: session.workspaceCwd,
          }),
          'Worktree handoff timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Worktree handoff failed',
          error,
          'handoff_worktree',
        );
      }
    },

    async forkSession(directive: string): Promise<DaemonForkSessionResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Fork session failed',
        'fork_session',
      );
      try {
        return await withActionTimeout(
          session.fork(directive),
          'Fork session timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Fork session failed',
          error,
          'fork_session',
          isSystemOverloadedError(error)
            ? { code: 'system_overloaded' }
            : undefined,
        );
      }
    },
  };
  return actions;
}

function waitForAcceptedPromptCompletion(
  activePrompts: Map<string, ActivePrompt>,
  settledPrompts: Map<string, SettledPrompt>,
  sessionId: string,
  controller: AbortController,
  promptId: string,
): Promise<PromptResult> {
  return new Promise<PromptResult>((resolve, reject) => {
    // IMPORTANT: Check settledPrompts BEFORE activePrompts. The turn event
    // may have already freed the active slot (allowing a new prompt to start).
    // If we checked activePrompts first, we'd find the NEXT prompt's controller
    // and incorrectly reject this one as aborted.
    const settledKey = getPromptSettledKey(sessionId, promptId);
    const settled = settledPrompts.get(settledKey);
    if (settled) {
      settledPrompts.delete(settledKey);
      if (settled.status === 'resolved') {
        resolve(settled.result);
      } else {
        reject(settled.error);
      }
      return;
    }
    const active = activePrompts.get(sessionId);
    if (active?.controller !== controller) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    if (active.promptId !== undefined && active.promptId !== promptId) {
      reject(new Error(`Prompt accepted with unexpected id ${promptId}`));
      return;
    }
    if (controller.signal.aborted) {
      activePrompts.delete(sessionId);
      reject(
        controller.signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
      return;
    }
    const cleanup = () => {
      controller.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      const current = activePrompts.get(sessionId);
      if (current?.controller === controller) {
        activePrompts.delete(sessionId);
      }
      cleanup();
      reject(
        controller.signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    };
    activePrompts.set(sessionId, {
      ...active,
      promptId,
      resolve: (result) => {
        cleanup();
        resolve(result);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    });
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Whether this browser has a prompt of any kind in flight for `sessionId`.
 *
 * Every active-prompt key scheme lives here. Readers that hand-rolled the
 * membership check would silently miss a new prompt kind, and a reader that
 * answers "no local prompt" for one that is running lets a lagging live-state
 * sample settle a turn this browser is still driving (#9487).
 */
export function hasLocallySubmittedPrompt(
  activePrompts: ReadonlyMap<string, ActivePrompt>,
  sessionId: string,
): boolean {
  return (
    activePrompts.has(sessionId) ||
    hasActiveShellPrompt(activePrompts, sessionId)
  );
}

export function getPromptSettledKey(
  sessionId: string,
  promptId: string,
): string {
  return JSON.stringify([sessionId, promptId]);
}

function getModeFromSessionContext(
  context: DaemonSessionContextStatus,
): string | undefined {
  const modes =
    typeof context.state.modes === 'object' && context.state.modes !== null
      ? (context.state.modes as Record<string, unknown>)
      : undefined;
  const mode = modes?.['currentModeId'] ?? modes?.['currentMode'];
  return typeof mode === 'string' ? mode : undefined;
}

function requireSessionForAction(
  addNotice: AddDaemonSessionNotice,
  session: DaemonSessionClient | undefined,
  action: string,
  operation: DaemonNoticeOperation,
): DaemonSessionClient {
  if (!session) {
    throw dispatchActionError(
      addNotice,
      action,
      'Daemon session is not connected',
      operation,
    );
  }
  return session;
}

function dispatchActionError(
  addNotice: AddDaemonSessionNotice,
  action: string,
  error: unknown,
  operation: DaemonNoticeOperation,
  opts?: {
    dispatchedNoticeKeys?: Set<string>;
    noticeOnceKey?: string;
    code?: string;
  },
): Error {
  if (
    error instanceof Error &&
    '_alreadyDispatched' in error &&
    error._alreadyDispatched === true
  ) {
    return error;
  }
  if (isAbortError(error)) {
    if (error instanceof Error) return error;
    const message = error instanceof DOMException ? error.message : 'Aborted';
    const abortError = new Error(message);
    abortError.name = 'AbortError';
    return abortError;
  }
  const message = error instanceof Error ? error.message : String(error);
  const overloaded =
    isSystemOverloadedError(error) || opts?.code === 'system_overloaded';
  const lockOverride = buildWorktreeGitLockedNoticeOverride(error);
  const restoreOverride = buildWorktreeRestoreIntegrityNoticeOverride(error);
  const noticeKey = opts?.noticeOnceKey;
  const dispatchedNoticeKeys = opts?.dispatchedNoticeKeys;
  if (!noticeKey || !dispatchedNoticeKeys?.has(noticeKey)) {
    addNotice({
      severity: overloaded
        ? 'warning'
        : (lockOverride?.severity ?? restoreOverride?.severity ?? 'error'),
      category: 'user_action',
      operation,
      code: isAcpChildCapacityError(error)
        ? 'acp_child_capacity_exhausted'
        : overloaded
          ? 'system_overloaded'
          : (lockOverride?.code ??
            restoreOverride?.code ??
            opts?.code ??
            `daemon.${operation}.failed`),
      message: `${action}: ${message}`,
      debugMessage: message,
      recoverable: true,
      ...(lockOverride ? { gitLock: lockOverride.gitLock } : {}),
    });
    if (noticeKey) {
      dispatchedNoticeKeys?.add(noticeKey);
    }
  }
  return markNoticeDispatched(
    error instanceof Error ? error : new Error(message),
  );
}

function getActionErrorNoticeKey(
  operation: DaemonNoticeOperation,
  error: unknown,
): string {
  return `${operation}:${getActionErrorMessage(error)}`;
}

function getActionErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTransientActionError(error: unknown): boolean {
  if (isAbortError(error)) return true;
  const status = extractHttpStatus(error);
  if (status !== undefined) {
    return status >= 500 || status === 408 || status === 429;
  }
  const message = getActionErrorMessage(error).toLowerCase();
  return (
    message.includes('timed out') ||
    message.includes('failed to fetch') ||
    message.includes('network error') ||
    message.includes('networkerror')
  );
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
      { once: true },
    );
  });
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

export function markNoticeDispatched(error: Error): Error {
  return Object.assign(error, {
    _alreadyDispatched: true as const,
  });
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function getSessionLoadNoticeOperation(
  mode: PendingSessionLoad['mode'],
): DaemonNoticeOperation {
  if (mode === 'resume') return 'resume_session';
  if (mode === 'attach') return 'attach_session';
  return 'load_session';
}
