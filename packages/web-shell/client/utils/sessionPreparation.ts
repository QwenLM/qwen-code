import {
  DAEMON_APPROVAL_MODES,
  type DaemonApprovalMode,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionClient,
  ReasoningSelection,
  ReasoningSelectionOptions,
  SessionStartupConfig,
} from '@qwen-code/sdk/daemon';
import { WEB_SHELL_SESSION_SOURCE_TYPE } from '../constants/sessions';
import type { SessionCreationNavigation } from '../daemon/session/types.js';
import { isAbortError } from './errorDetail.js';

const SESSION_CREATED_CALLBACK_TIMEOUT_MS = 30_000;

export type CreatedPromptSession = {
  sessionId: string;
  worktree?: { slug: string; path: string; branch: string };
  branch?: { name: string; baseBranch: string };
  modelApplied?: boolean;
  planModeApplied?: boolean;
  displayName?: string;
  updateMetadata?: DaemonSessionClient['updateMetadata'];
};

const CREATE_DISPLAY_NAME_MAX_LENGTH = 200;

function sanitizeCreateDisplayName(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const sliced = value.slice(0, CREATE_DISPLAY_NAME_MAX_LENGTH);
  const trimmed = sliced.trim();
  if (!trimmed) return undefined;
  for (const character of trimmed) {
    const code = character.charCodeAt(0);
    if (code <= 31 || code === 127) return undefined;
  }
  return trimmed;
}

type PromptSessionActions = {
  createSession: (options?: {
    workspaceCwd?: string;
    getCurrentWorkspaceCwd?: () => string | undefined;
    sessionContext?: DaemonProductSessionContext;
    modelServiceId?: string;
    startupConfig?: SessionStartupConfig;
    persistReasoningPreference?: boolean;
    approvalMode?: DaemonApprovalMode;
    planMode?: boolean;
    sourceType?: string;
    displayName?: string;
    titleSource?: 'manual' | 'auto';
    worktree?: {
      slug?: string;
      baseRef?: string;
      branch?: string;
      lazy?: boolean;
    };
    branch?: { name: string };
    keepOnNavigation?: boolean;
    navigationOutcome?: SessionCreationNavigation;
    sourceVersion?: number;
    getCurrentSourceVersion?: () => number;
  }) => Promise<CreatedPromptSession>;
  attachSession: () => Promise<void>;
  clearSession: () => Promise<void>;
  releaseSession: (sessionId: string) => Promise<void>;
  setApprovalMode?: (
    mode: DaemonApprovalMode,
    opts?: { planMode?: boolean },
  ) => Promise<{ mode: string }>;
  setModel: (modelId: string) => Promise<unknown>;
  setReasoningEffort: (
    value: ReasoningSelection,
    opts?: ReasoningSelectionOptions,
  ) => Promise<void>;
};

export function isDaemonApprovalMode(mode: string): mode is DaemonApprovalMode {
  return DAEMON_APPROVAL_MODES.includes(mode as DaemonApprovalMode);
}

function isSupersededSessionLoad(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === 'AbortError' &&
    error.message.includes('superseded by a newer request')
  );
}

export async function createAndAttachSessionForPrompt({
  sessionActions,
  modelId,
  startupConfig,
  supportsSessionStartupConfig,
  reasoningEffort,
  persistWelcomeReasoning,
  modeId,
  planMode = false,
  workspaceCwd,
  sessionContext,
  worktree,
  branch,
  sessionSourceType = WEB_SHELL_SESSION_SOURCE_TYPE,
  displayName,
  titleSource,
  onSessionCreated,
  onSessionAllocated,
  onSessionMetadataFallback,
  getCurrentSessionId,
  getCurrentWorkspaceCwd,
  sourceVersion,
  getCurrentSourceVersion,
  retainAttachedSession,
  warn = console.warn,
}: {
  sessionActions: PromptSessionActions;
  modelId?: string;
  startupConfig?: SessionStartupConfig;
  supportsSessionStartupConfig?: boolean;
  reasoningEffort?: ReasoningSelection;
  /**
   * True only when `reasoningEffort` came from the user's pending Welcome
   * selection, never from a resolved policy. Controls both create-time and
   * fallback reasoning persistence.
   */
  persistWelcomeReasoning?: boolean;
  modeId?: string;
  planMode?: boolean;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
  worktree?: {
    slug?: string;
    baseRef?: string;
    branch?: string;
    lazy?: boolean;
  };
  branch?: { name: string };
  /**
   * Creator attribution recorded on the session. Embedded hosts pass their own
   * value so their sessions stay distinguishable from browser Web Shell ones.
   */
  sessionSourceType?: string;
  /** Optional initial title folded into workspace `POST /session` when valid. */
  displayName?: string;
  /** Provenance paired with `displayName` (`'auto'` by default on the daemon). */
  titleSource?: 'manual' | 'auto';
  /**
   * `detachedSession` is set when navigation takes ownership of the view.
   * Session-targeted actions must then use the created client directly.
   */
  onSessionCreated?: (
    sessionId: string,
    detachedSession: DaemonSessionClient | undefined,
    createdSession: CreatedPromptSession,
  ) => Promise<void> | void;
  onSessionAllocated?: (sessionId: string) => void;
  /**
   * Non-blocking hook invoked synchronously after `onSessionCreated` (if any)
   * and before `attachSession()` so callers can inspect
   * `createdSession.displayName` and kick off an unawaited fallback metadata
   * write on older daemons without blocking `attachSession()` or the first
   * prompt.
   */
  onSessionMetadataFallback?: (
    sessionId: string,
    detachedSession: DaemonSessionClient | undefined,
    createdSession: CreatedPromptSession,
  ) => void;
  getCurrentSessionId: () => string | undefined;
  getCurrentWorkspaceCwd?: () => string | undefined;
  sourceVersion?: number;
  getCurrentSourceVersion?: () => number;
  retainAttachedSession?: () => boolean;
  warn?: (message?: unknown, ...optionalParams: unknown[]) => void;
}): Promise<{
  worktree?: { slug: string; path: string; branch: string };
  branch?: { name: string; baseBranch: string };
  detachedSession?: DaemonSessionClient;
}> {
  // Seed the approval mode in the create request itself so the daemon applies
  // it atomically at spawn (`POST /session` → `spawnOrAttach({ approvalMode })`),
  // saving a follow-up round-trip. Approval mode is fail-closed at spawn: if the
  // requested mode can't be applied the session is not created (this call
  // rejects), rather than silently running in a different mode than requested.
  // Standalone also seeds the selected model atomically because its create
  // route already owns model selection and must not silently fall back after a
  // failed best-effort switch.
  const approvalMode =
    modeId && isDaemonApprovalMode(modeId) ? modeId : undefined;
  // A submitted prompt owns its session: when the user navigates away mid
  // create, keep the created client (unbound) instead of aborting, so the
  // prompt can still be dispatched. Only this first-prompt flow opts in.
  const navigationOutcome: SessionCreationNavigation = {
    bound: true,
    ...(retainAttachedSession ? { retainAttachedSession } : {}),
  };
  const navigationOwnership =
    sourceVersion !== undefined
      ? { sourceVersion, getCurrentSourceVersion }
      : {};
  // The SDK verifies that startupConfig was applied before returning. Older
  // backends without `session_startup_config` keep the post-create model and
  // reasoning setters as a fallback.
  //
  // For workspace sessions selecting only a model (no reasoning effort and no
  // explicit non-persisting startupConfig), pass top-level `modelServiceId` on
  // `POST /session` instead of `startupConfig`: the daemon applies it via
  // `unstable_setSessionModel` in the same request, preserving workspace
  // default persistence and best-effort fallback (`modelApplied`).
  const isStandalone = sessionContext?.kind === 'standalone';
  const normalizedModelId = modelId?.trim() || undefined;
  const resolvedStartupConfig: SessionStartupConfig | undefined = startupConfig
    ? {
        ...startupConfig,
        ...(supportsSessionStartupConfig &&
        reasoningEffort !== undefined &&
        startupConfig.reasoningEffort === undefined
          ? { reasoningEffort }
          : {}),
      }
    : supportsSessionStartupConfig &&
        normalizedModelId &&
        reasoningEffort !== undefined
      ? {
          modelServiceId: normalizedModelId,
          reasoningEffort,
        }
      : undefined;
  const sendWorkspaceModelAtCreate =
    !isStandalone &&
    !resolvedStartupConfig &&
    supportsSessionStartupConfig &&
    normalizedModelId !== undefined;
  const sendPlanModeAtCreate =
    !isStandalone &&
    planMode &&
    approvalMode !== undefined &&
    approvalMode !== 'plan';
  const persistEffortPreference =
    !isStandalone && persistWelcomeReasoning === true;
  const persistReasoningPreferenceAtCreate =
    persistEffortPreference &&
    resolvedStartupConfig?.reasoningEffort !== undefined;
  const createDisplayName = !isStandalone
    ? sanitizeCreateDisplayName(displayName)
    : undefined;
  const created = await sessionActions.createSession(
    isStandalone
      ? {
          sessionContext,
          ...(resolvedStartupConfig
            ? { startupConfig: resolvedStartupConfig }
            : normalizedModelId
              ? { modelServiceId: normalizedModelId }
              : {}),
          ...(approvalMode ? { approvalMode } : {}),
          keepOnNavigation: true,
          navigationOutcome,
          ...navigationOwnership,
        }
      : {
          workspaceCwd,
          getCurrentWorkspaceCwd,
          sessionContext,
          sourceType: sessionSourceType,
          ...(createDisplayName !== undefined
            ? {
                displayName: createDisplayName,
                ...(titleSource !== undefined ? { titleSource } : {}),
              }
            : {}),
          ...(resolvedStartupConfig
            ? { startupConfig: resolvedStartupConfig }
            : sendWorkspaceModelAtCreate
              ? { modelServiceId: normalizedModelId }
              : {}),
          ...(persistReasoningPreferenceAtCreate
            ? { persistReasoningPreference: true }
            : {}),
          ...(approvalMode ? { approvalMode } : {}),
          ...(sendPlanModeAtCreate ? { planMode: true } : {}),
          ...(worktree ? { worktree } : {}),
          ...(branch ? { branch } : {}),
          keepOnNavigation: true,
          navigationOutcome,
          ...navigationOwnership,
        },
  );
  const {
    sessionId,
    worktree: worktreeInfo,
    branch: branchInfo,
    modelApplied,
    planModeApplied,
  } = created;
  onSessionAllocated?.(sessionId);
  const getDetachedSession = () =>
    navigationOutcome.bound
      ? undefined
      : (created as unknown as DaemonSessionClient);
  let preparationStep = 'prepare new session';
  try {
    if (onSessionCreated) {
      preparationStep = 'run onSessionCreated';
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          onSessionCreated(sessionId, getDetachedSession(), created),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('onSessionCreated timed out')),
              SESSION_CREATED_CALLBACK_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    onSessionMetadataFallback?.(sessionId, getDetachedSession(), created);
    if (navigationOutcome.bound) {
      preparationStep = 'verify session identity';
      const sessionIdBeforeAttach = getCurrentSessionId();
      if (
        sessionIdBeforeAttach !== undefined &&
        sessionIdBeforeAttach !== sessionId
      ) {
        throw new Error(
          `Session changed before attach: expected ${sessionId}, found ${sessionIdBeforeAttach}`,
        );
      }
      preparationStep = 'attach new session';
      try {
        await sessionActions.attachSession();
      } catch (error) {
        if (navigationOutcome.bound || !isAbortError(error)) {
          throw error;
        }
      }
      preparationStep = 'verify attached session';
      const sessionIdAfterAttach = getCurrentSessionId();
      if (
        navigationOutcome.bound &&
        sessionIdAfterAttach !== undefined &&
        sessionIdAfterAttach !== sessionId
      ) {
        throw new Error(
          `Session changed while attaching: expected ${sessionId}, found ${sessionIdAfterAttach}`,
        );
      }
    }

    // The model is normally best-effort because the composer may already match
    // the daemon. An explicit model-bound reasoning choice is different: it
    // must never be applied after a failed switch to an unknown model.
    // Standalone sessions skip the post-attach switch because create already
    // carries modelServiceId. The daemon applies it best-effort at spawn and
    // reports the outcome as modelApplied on the create response — a failed
    // apply must not proceed to the model-bound reasoning switch on the wrong
    // model (the outer catch releases the session); without one we warn and
    // keep the session on the agent default model.
    if (
      normalizedModelId &&
      !resolvedStartupConfig &&
      (isStandalone || sendWorkspaceModelAtCreate) &&
      modelApplied === false
    ) {
      if (reasoningEffort) {
        preparationStep = 'confirm the requested model was applied';
        throw new Error(
          `The requested model ${normalizedModelId} was not applied to the ${isStandalone ? 'standalone ' : ''}session; it is running on the agent default model.`,
        );
      }
      warn(
        `[WebShell] ${isStandalone ? 'standalone ' : ''}session is running on the agent default model: failed to apply ${normalizedModelId} at spawn.`,
      );
    }
    if (
      normalizedModelId &&
      !resolvedStartupConfig &&
      !isStandalone &&
      !(sendWorkspaceModelAtCreate && modelApplied !== undefined)
    ) {
      preparationStep = 'set model for new session';
      const detachedSession = getDetachedSession();
      try {
        if (detachedSession) await detachedSession.setModel(normalizedModelId);
        else await sessionActions.setModel(normalizedModelId);
      } catch (error) {
        if (reasoningEffort) throw error;
        warn('[WebShell] failed to set model for new session:', error);
      }
    }
    if (planMode && !(sendPlanModeAtCreate && planModeApplied === true)) {
      preparationStep = 'enable Plan for new session';
      const detachedSession = getDetachedSession();
      if (
        !approvalMode ||
        approvalMode === 'plan' ||
        (!detachedSession && !sessionActions.setApprovalMode)
      )
        throw new Error(
          'Plan requires an execution approval mode and session mode control.',
        );
      const currentSessionId = getCurrentSessionId();
      if (
        !detachedSession &&
        currentSessionId !== undefined &&
        currentSessionId !== sessionId
      ) {
        throw new Error('Session changed before enabling Plan.');
      }
      const result = detachedSession
        ? await detachedSession.client.setSessionApprovalMode(
            sessionId,
            approvalMode,
            { clientId: detachedSession.clientId, planMode: true },
          )
        : await sessionActions.setApprovalMode?.(approvalMode, {
            planMode: true,
          });
      if (result?.mode !== 'plan') {
        throw new Error('Daemon did not confirm Plan mode.');
      }
    }
    if (
      reasoningEffort &&
      resolvedStartupConfig?.reasoningEffort === undefined
    ) {
      preparationStep = 'set reasoning effort';
      const detachedSession = getDetachedSession();
      const reasoningOptions = {
        persistModelPreference: persistEffortPreference,
      };
      if (detachedSession) {
        await detachedSession.setConfigOption(
          'reasoning_effort',
          reasoningEffort,
          reasoningOptions,
        );
      } else {
        await sessionActions.setReasoningEffort(
          reasoningEffort,
          reasoningOptions,
        );
      }
    }
  } catch (error) {
    warn(`[WebShell] failed to ${preparationStep}:`, error);
    if (isSupersededSessionLoad(error)) {
      // A newer controlled session request won latest-wins and now owns the
      // provider; its switch already detached this client. Keep the created
      // session on the daemon as a normal list entry — a later loadSession
      // attaches it fresh — and skip cleanup that would target the winner's
      // (or a missing) client.
      warn(
        '[WebShell] first-prompt preparation superseded; keeping session for later attach:',
        sessionId,
      );
      throw error;
    }
    const detachedSession = getDetachedSession();
    if (detachedSession) {
      // releaseSession/clearSession target the provider's current session,
      // which is the one the user navigated to; release through the created
      // client instead and leave the connection alone.
      await detachedSession.close().catch((releaseError: unknown) => {
        warn('[WebShell] failed to release unattached session:', releaseError);
      });
      throw error;
    }
    await sessionActions
      .releaseSession(sessionId)
      .catch((releaseError: unknown) => {
        warn('[WebShell] failed to release unattached session:', releaseError);
      });
    const currentSessionId = getCurrentSessionId();
    if (currentSessionId === undefined || currentSessionId === sessionId) {
      await sessionActions.clearSession().catch((clearError: unknown) => {
        warn('[WebShell] failed to clear unattached session:', clearError);
      });
    } else {
      warn(
        `[WebShell] skipping clearSession: expected ${sessionId}, found ${currentSessionId}`,
      );
    }
    throw error;
  }
  return {
    ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
    ...(branchInfo ? { branch: branchInfo } : {}),
    get detachedSession() {
      return getDetachedSession();
    },
  };
}
