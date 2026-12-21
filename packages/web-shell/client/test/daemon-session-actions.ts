import { vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonContinueSessionResult,
  DaemonSessionBtwStreamEvent,
  DaemonSessionClient,
  DaemonSessionContextStatus,
} from '@qwen-code/sdk/daemon';
import {
  createAcceptedPermissionTracker,
  type AcceptedPermissionTracker,
} from '../daemon/session/accepted-permissions.js';
import { createDaemonSessionActions } from '../daemon/session/actions';
import type { WebShellSessionAdapter } from '../daemon/session/session-adapter';
import type { SessionConfigSyncMap } from '../daemon/session/session-config-sync';
import type {
  ActivePrompt,
  DaemonActivePromptState,
  DaemonConnectionState,
  DaemonProductSessionContext,
  PendingSessionLoad,
  SettledPrompt,
} from '../daemon/session/types';

export function createActionsHarness(
  opts: {
    activePrompts?: Map<string, ActivePrompt>;
    addNotice?: ReturnType<typeof vi.fn>;
    clearLiveJournalRepair?: ReturnType<typeof vi.fn>;
    connection?: DaemonConnectionState;
    deferConnectionUpdates?: boolean;
    onConnectionChange?: (connection: DaemonConnectionState) => void;
    createDetachedSession?: ReturnType<typeof vi.fn>;
    createDetachedStandaloneSession?: ReturnType<typeof vi.fn>;
    restoreDetachedWorktreeSession?: ReturnType<typeof vi.fn>;
    daemonActivePromptRef?: {
      current: DaemonActivePromptState | undefined;
    };
    flushTranscript?: ReturnType<typeof vi.fn>;
    getSnapshot?: () => {
      blocks?: readonly unknown[];
      activeAssistantBlockId: string | undefined;
    };
    isEventStreamLive?: (sessionId: string) => boolean;
    getCapabilities?: () => DaemonCapabilities | undefined;
    acceptedPermissions?: AcceptedPermissionTracker;
    hasSessionActivePrompt?: () => boolean;
    manualSessionClearRef?: { current: boolean | Promise<void> };
    onPromptAdmitted?: ReturnType<typeof vi.fn>;
    onPromptSettled?: ReturnType<typeof vi.fn>;
    onContinuationAdmitted?: ReturnType<typeof vi.fn>;
    onPromptRemoved?: ReturnType<typeof vi.fn>;
    onGeneratedUiInvalidated?: ReturnType<typeof vi.fn>;
    passiveAssistantDoneTimerRef?: {
      current: ReturnType<typeof setTimeout> | undefined;
    };
    pendingSessionLoadRef?: { current: PendingSessionLoad | undefined };
    settleRestoredActivePrompt?: ReturnType<typeof vi.fn>;
    abortEventStream?: ReturnType<typeof vi.fn>;
    restartEventStream?: ReturnType<typeof vi.fn>;
    isPageHidden?: () => boolean;
    detachSessionOnPageHide?: ReturnType<typeof vi.fn>;
    beginSessionCreate?: ReturnType<typeof vi.fn>;
    retainSessionForPageHide?: ReturnType<typeof vi.fn>;
    session?: ReturnType<typeof createMockSession>;
    getSessionAdapter?: () => WebShellSessionAdapter | undefined;
    setAttachSessionNonce?: ReturnType<typeof vi.fn>;
    setRestoreSessionId?: ReturnType<typeof vi.fn>;
    setRestoreSessionContext?: ReturnType<typeof vi.fn>;
    getDefaultSessionContext?: () => DaemonProductSessionContext | undefined;
    getClient?: () => DaemonClient | undefined;
    getEventDetailMode?: () => 'full' | 'summary';
    getPromptStatus?: () => 'idle' | 'waiting' | 'streaming';
  } = {},
) {
  let connection: DaemonConnectionState = opts.connection ?? {
    status: 'connected',
    workspaceCwd: '/workspace',
  };
  const connectionUpdates: Array<() => void> = [];
  const replaceConnection = (next: DaemonConnectionState) => {
    connection = next;
  };
  const sessionRef = {
    current: opts.session as unknown as DaemonSessionClient | undefined,
  };
  const activePromptsRef = {
    current: opts.activePrompts ?? new Map<string, ActivePrompt>(),
  };
  const settledPromptsRef = { current: new Map<string, SettledPrompt>() };
  const pendingSessionLoadRef =
    opts.pendingSessionLoadRef ??
    ({ current: undefined } as {
      current: PendingSessionLoad | undefined;
    });
  const setPromptStatus = vi.fn();
  const settleRestoredActivePrompt =
    opts.settleRestoredActivePrompt ?? vi.fn(() => false);
  const passiveAssistantDoneTimerRef =
    opts.passiveAssistantDoneTimerRef ??
    ({ current: undefined } as {
      current: ReturnType<typeof setTimeout> | undefined;
    });
  const store = {
    reset: vi.fn(),
    appendLocalUserMessage: vi.fn(),
    updateLocalUserMessage: vi.fn(),
    dispatch: vi.fn(),
    getSnapshot: vi.fn(
      opts.getSnapshot ??
        (() => ({ blocks: [], activeAssistantBlockId: undefined })),
    ),
  };
  const sessionConfigGeneration: SessionConfigSyncMap = new WeakMap();
  const actions = createDaemonSessionActions({
    store: store as never,
    sessionRef,
    getSessionAdapter: opts.getSessionAdapter,
    activePromptsRef,
    settledPromptsRef,
    pendingSessionLoadRef,
    pendingSessionLoadIdRef: { current: 0 },
    sessionConfigGeneration,
    sessionRecoveryGeneration: new WeakMap(),
    heartbeatSupportedRef: { current: false },
    manualSessionClearRef: opts.manualSessionClearRef ?? { current: false },
    pendingStrictDetachRef: { current: undefined },
    skipNextCleanupDetachSessionRef: { current: undefined },
    passiveAssistantDoneTimerRef,
    daemonActivePromptRef: opts.daemonActivePromptRef ?? { current: undefined },
    flushTranscript: opts.flushTranscript ?? vi.fn(),
    settleRestoredActivePrompt,
    getCreateSessionRequest: () => ({ workspaceCwd: '/workspace' }),
    createDetachedSession: (opts.createDetachedSession ??
      vi.fn(
        async () =>
          createMockSession(
            'detached-session',
          ) as unknown as DaemonSessionClient,
      )) as () => Promise<DaemonSessionClient>,
    createDetachedStandaloneSession: (opts.createDetachedStandaloneSession ??
      vi.fn(
        async () =>
          createMockSession(
            'detached-standalone-session',
          ) as unknown as DaemonSessionClient,
      )) as () => Promise<DaemonSessionClient>,
    restoreDetachedWorktreeSession: (opts.restoreDetachedWorktreeSession ??
      vi.fn(async (sessionId: string) =>
        createMockSession(sessionId),
      )) as () => Promise<DaemonSessionClient>,
    getDefaultSessionContext:
      opts.getDefaultSessionContext ?? (() => undefined),
    getClient: opts.getClient,
    getConnection: () => connection,
    getPromptStatus: opts.getPromptStatus ?? (() => 'idle'),
    getEventDetailMode: opts.getEventDetailMode ?? (() => 'full'),
    hasSessionActivePrompt: opts.hasSessionActivePrompt ?? (() => false),
    resetCurrentSessionActivePrompt: vi.fn(),
    abortEventStream: opts.abortEventStream ?? vi.fn(),
    restartEventStream: opts.restartEventStream ?? vi.fn(),
    isEventStreamLive:
      opts.isEventStreamLive ?? (() => connection.status === 'connected'),
    isPageHidden: opts.isPageHidden ?? (() => false),
    detachSessionOnPageHide: opts.detachSessionOnPageHide ?? vi.fn(),
    beginSessionCreate: opts.beginSessionCreate ?? vi.fn(() => vi.fn()),
    retainSessionForPageHide:
      opts.retainSessionForPageHide ?? vi.fn(() => vi.fn()),
    getCapabilities: opts.getCapabilities ?? (() => connection.capabilities),
    acceptedPermissions:
      opts.acceptedPermissions ?? createAcceptedPermissionTracker(),
    addNotice: opts.addNotice ?? vi.fn(),
    clearLiveJournalRepair: opts.clearLiveJournalRepair,
    onPromptAdmitted: opts.onPromptAdmitted,
    onPromptSettled: opts.onPromptSettled,
    onContinuationAdmitted: opts.onContinuationAdmitted,
    onPromptRemoved: opts.onPromptRemoved,
    onGeneratedUiInvalidated: opts.onGeneratedUiInvalidated,
    setConnection: (update) => {
      const apply = () => {
        connection = typeof update === 'function' ? update(connection) : update;
        opts.onConnectionChange?.(connection);
      };
      if (opts.deferConnectionUpdates) connectionUpdates.push(apply);
      else apply();
    },
    setPromptStatus,
    setRestoreSessionId: opts.setRestoreSessionId ?? vi.fn(),
    setRestoreSessionContext: opts.setRestoreSessionContext ?? vi.fn(),
    setRestoreMode: vi.fn(),
    setRestoreSessionNonce: vi.fn(),
    setAttachSessionNonce: opts.setAttachSessionNonce ?? vi.fn(),
    setNewSessionNonce: vi.fn(),
  });
  return {
    actions,
    flushConnectionUpdates: () => {
      for (const apply of connectionUpdates.splice(0)) apply();
    },
    sessionConfigGeneration,
    activePromptsRef,
    settledPromptsRef,
    getConnection: () => connection,
    passiveAssistantDoneTimerRef,
    pendingSessionLoadRef,
    replaceConnection,
    sessionRef,
    settleRestoredActivePrompt,
    setPromptStatus,
    store,
  };
}

export function createMockSession(
  sessionId: string,
  clientId = `client-${sessionId}`,
) {
  return {
    sessionId,
    workspaceCwd: '/workspace',
    clientId,
    client: {
      workspaceByCwd: vi.fn(() => ({
        reloadModelProviders: vi.fn(async () => ({
          status: 'applied' as string,
        })),
        workspaceProviders: vi.fn(async () => workspaceProvidersStatus('low')),
      })),
      createOrAttachSession: vi.fn(),
      branchSession: vi.fn(),
      detachSession: vi.fn(async () => undefined),
      setSessionApprovalMode: vi.fn(async () => ({
        sessionId,
        mode: 'default',
        previous: 'default',
        persisted: false,
      })),
      listWorkspaceSessions: vi.fn(),
      listStandaloneSessions: vi.fn(),
      closeSession: vi.fn(),
      sessionWorkflowTaskAction: vi.fn(),
      removeSessionAttachment: vi.fn(async () => true),
      upsertSessionSource: vi.fn(async () => ({ revision: 1 })),
    },
    savedWorkflow: vi.fn(),
    cancel: vi.fn(async () => undefined),
    btw: vi.fn(async () => ({ sessionId, answer: 'Legacy answer' })),
    btwStream: vi.fn(
      async function* (): AsyncGenerator<DaemonSessionBtwStreamEvent> {
        yield {
          v: 1,
          type: 'done',
          requestId: 'btw-request',
          answer: 'Side answer',
        } as const;
      },
    ),
    context: vi.fn(async () => contextStatus(sessionId)),
    detach: vi.fn(async () => undefined),
    setModel: vi.fn(async () => ({})),
    rateSessionTurn: vi.fn(async () => ({ recorded: true })),
    setConfigOption: vi.fn(async (_configId: string, value: string) => ({
      configOptions: reasoningConfigOptions(value),
      persisted: false,
    })),
    uploadAttachment: vi.fn(
      async (data: Blob, name: string, mimeType: string) => ({
        type: mimeType.startsWith('image/')
          ? ('image' as const)
          : ('resource' as const),
        attachmentId: name,
        mimeType,
        size: data.size,
      }),
    ),
    readAttachment: vi.fn(async () => ({
      data: 'aGVsbG8=',
      mimeType: 'text/plain',
    })),
    listAttachments: vi.fn(async () => []),
    removeAttachment: vi.fn(async () => true),
    removePendingPrompt: vi.fn(async () => ({ removed: true })),
    shellCommand: vi.fn(async () => ({ promptId: 'shell-prompt-1' })),
    submitPrompt: vi.fn(async () => ({ promptId: 'prompt-1' })),
    continueSession: vi.fn(
      async (_signal?: AbortSignal): Promise<DaemonContinueSessionResult> => ({
        accepted: true,
        interruption: 'interrupted_prompt',
        promptId: 'continue-1',
        lastEventId: 7,
        eventEpoch: 'epoch-1',
      }),
    ),
    supportedCommands: vi.fn(async () => supportedCommandsStatus(sessionId)),
    stats: vi.fn(),
    contextUsage: vi.fn(),
    getRewindSnapshots: vi.fn(),
    rewind: vi.fn(),
    tasks: vi.fn(async () => ({ v: 1 as const, sessionId, tasks: [] })),
    workflowTasks: vi.fn(async () => ({
      v: 1 as const,
      sessionId,
      tasks: [],
    })),
    controlWorkflowTask: vi.fn(),
    goal: vi.fn(),
    controlGoal: vi.fn(),
  };
}

export function reasoningConfigOptions(currentValue: string) {
  return [
    {
      id: 'reasoning_effort',
      currentValue,
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'xhigh' },
      ],
    },
  ];
}

export function workspaceProvidersStatus(
  currentValue: string,
): NonNullable<DaemonConnectionState['providers']> {
  return {
    v: 1,
    workspaceCwd: '/workspace',
    initialized: true,
    current: { modelId: 'qwen3.8-max' },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            isCurrent: true,
            isRuntime: false,
            configOptions: reasoningConfigOptions(currentValue),
          },
        ],
      },
    ],
  };
}

export function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

export function commandRaw(name: string) {
  return {
    name,
    description: '',
    input: null,
  };
}

export function supportedCommandsStatus(sessionId: string, ...names: string[]) {
  return {
    v: 1 as const,
    sessionId,
    availableCommands: names.map(commandRaw),
    availableSkills: [],
  };
}

export function contextStatus(sessionId: string): DaemonSessionContextStatus {
  return {
    v: 1 as const,
    sessionId,
    workspaceCwd: '/workspace',
    state: {},
  };
}

export function createModelRefreshHarness() {
  const session = createMockSession('session-a');
  const workspace = session.client.workspaceByCwd();
  session.client.workspaceByCwd.mockReturnValue(workspace);
  const context = contextStatus('session-a');
  context.state.models = {
    currentModelId: 'new-default',
    availableModels: [
      { modelId: 'old-model', name: 'Old' },
      { modelId: 'new-model', name: 'New' },
    ],
  };
  session.context.mockResolvedValue(context);
  const h = createActionsHarness({
    session,
    connection: {
      status: 'connected',
      sessionId: 'session-a',
      workspaceCwd: '/workspace',
      currentModel: 'old-model',
      models: [{ id: 'old-model' }],
    },
  });
  return { ...h, session, workspace, context };
}
