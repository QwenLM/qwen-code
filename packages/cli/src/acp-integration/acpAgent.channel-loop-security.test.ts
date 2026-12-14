/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import { PromptRegistry } from '@qwen-code/qwen-code-core/prompts/prompt-registry.js';
import { ResourceRegistry } from '@qwen-code/qwen-code-core/resources/resource-registry.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { getDefaultReasoningConfig } from './model-configuration.js';

// Spy-mode interception so the unverifiable-inode degradation test can
// pose the managed-directory stats; everything else delegates to the real
// implementation.
vi.mock('node:fs/promises', { spy: true });

// Mock cleanup module before importing anything else
const { mockRunExitCleanup, mockRegisterCleanup } = vi.hoisted(() => ({
  mockRunExitCleanup: vi.fn().mockResolvedValue(undefined),
  mockRegisterCleanup: vi.fn(),
}));
const mockRegisterSession = vi.hoisted(() => {
  let next = 0;
  return vi.fn().mockImplementation(() => {
    next += 1;
    return Promise.resolve({
      registered: true,
      slot: next.toString(16).padStart(8, '0'),
    });
  });
});
const mockPeerMessagingStart = vi.hoisted(() => vi.fn());
const mockGetLastPeerInboxFailure = vi.hoisted(() =>
  vi.fn((): { cause: string } | null => null),
);
vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: {
    start: (...args: unknown[]) => mockPeerMessagingStart(...args),
  },
}));
const { mockStartNonInteractiveOpenAILogHousekeeping } = vi.hoisted(() => ({
  mockStartNonInteractiveOpenAILogHousekeeping: vi.fn(),
}));
const { mockMcpPoolDrainAll, mockMcpPoolGetSnapshot } = vi.hoisted(() => ({
  mockMcpPoolDrainAll: vi
    .fn()
    .mockResolvedValue({ drained: 0, forced: 0, errors: [] }),
  mockMcpPoolGetSnapshot: vi.fn().mockReturnValue({
    total: 0,
    subprocessCount: 0,
    byName: {},
  }),
}));
const { mockPersistSessionUsageOnClose } = vi.hoisted(() => ({
  mockPersistSessionUsageOnClose: vi.fn(),
}));
vi.mock('../utils/cleanup.js', () => ({
  runExitCleanup: mockRunExitCleanup,
  registerCleanup: mockRegisterCleanup,
}));
vi.mock('../utils/usage-persistence.js', () => ({
  persistSessionUsageOnClose: mockPersistSessionUsageOnClose,
}));
vi.mock('../services/housekeeping/scheduler.js', () => ({
  startNonInteractiveOpenAILogHousekeeping:
    mockStartNonInteractiveOpenAILogHousekeeping,
}));

// Mock the ACP SDK
const { mockConnectionState } = vi.hoisted(() => {
  const state = {
    resolve: () => {},
    promise: null as unknown as Promise<void>,
    reset() {
      state.promise = new Promise<void>((r) => {
        state.resolve = r;
      });
    },
  };
  state.reset();
  return { mockConnectionState: state };
});

const { mockExtensionManagerState } = vi.hoisted(() => ({
  mockExtensionManagerState: {
    extensions: [] as Array<Record<string, unknown>>,
    refreshCache: vi.fn().mockResolvedValue(undefined),
    getExtensionSettingsPathOptions: vi.fn(),
  },
}));

const { mockRunManagedAutoMemoryDream, mockRunManagedRememberByAgent } =
  vi.hoisted(() => ({
    mockRunManagedAutoMemoryDream: vi.fn(),
    mockRunManagedRememberByAgent: vi.fn(),
  }));

const { mockExecuteGeneration } = vi.hoisted(() => ({
  mockExecuteGeneration: vi.fn(),
}));
vi.mock('./generation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./generation.js')>()),
  executeGeneration: mockExecuteGeneration,
}));

const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

const { mockPreloadContentGenerator } = vi.hoisted(() => ({
  mockPreloadContentGenerator: vi.fn().mockResolvedValue(undefined),
}));

const { mockListWorkflowSnapshots, mockClaimInterruptedWorkflowRuns } =
  vi.hoisted(() => ({
    mockListWorkflowSnapshots: vi.fn().mockResolvedValue([]),
    mockClaimInterruptedWorkflowRuns: vi.fn().mockResolvedValue([]),
  }));
const {
  mockReadWorkflowSnapshot,
  mockReadWorkflowCheckpoint,
  mockClaimInterruptedWorkflowRun,
} = vi.hoisted(() => ({
  mockReadWorkflowSnapshot: vi.fn().mockResolvedValue(undefined),
  mockReadWorkflowCheckpoint: vi.fn().mockResolvedValue(undefined),
  mockClaimInterruptedWorkflowRun: vi.fn().mockResolvedValue(undefined),
}));
const { mockListSavedWorkflows } = vi.hoisted(() => ({
  mockListSavedWorkflows: vi.fn().mockResolvedValue([]),
}));
const { mockResolveSavedWorkflowScript } = vi.hoisted(() => ({
  mockResolveSavedWorkflowScript: vi.fn(),
}));
const { mockAddDaemonRequestAttribute } = vi.hoisted(() => ({
  mockAddDaemonRequestAttribute: vi.fn(),
}));
const { mockRestoreWorktreeContext } = vi.hoisted(() => ({
  mockRestoreWorktreeContext: vi.fn().mockResolvedValue({
    contextMessage: null,
    session: null,
  }),
}));

const { mockExtractDaemonTraceContext, mockWithDaemonSpan } = vi.hoisted(() => {
  const mockSessionStartSpan = { setAttribute: vi.fn() };
  return {
    mockExtractDaemonTraceContext: vi.fn(),
    mockSessionStartSpan,
    mockWithDaemonSpan: vi.fn(
      async (
        _name: string,
        _attributes: Record<string, unknown>,
        fn: (span: typeof mockSessionStartSpan | undefined) => Promise<unknown>,
      ) => await fn(mockSessionStartSpan),
    ),
  };
});

const mockMcpServerRequiresOAuth = vi.hoisted(() => new Map<string, boolean>());

const { mockMcpApprovals, mockGetPendingGatedMcpServers } = vi.hoisted(() => ({
  mockMcpApprovals: {
    getState: vi.fn().mockReturnValue('approved'),
    setState: vi.fn().mockResolvedValue(undefined),
  },
  mockGetPendingGatedMcpServers: vi.fn().mockReturnValue([]),
}));

vi.mock('../config/mcpApprovals.js', () => ({
  loadMcpApprovals: () => mockMcpApprovals,
  getPendingGatedMcpServers: mockGetPendingGatedMcpServers,
  getPromptableMcpServers: vi.fn().mockReturnValue([]),
}));

vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentclientprotocol/sdk')>()),
  AgentSideConnection: vi.fn().mockImplementation(() => ({
    get closed() {
      return mockConnectionState.promise;
    },
  })),
  RequestError: class RequestError extends Error {
    code: number;
    data: unknown;
    constructor(code: number, message: string, data?: unknown) {
      super(message);
      this.code = code;
      this.data = data;
    }
    static authRequired = vi
      .fn()
      .mockImplementation((data: unknown, msg: string) => {
        const err = new Error(msg);
        Object.assign(err, data);
        return err;
      });
    static invalidParams = vi
      .fn()
      .mockImplementation((data: unknown, msg: string) => {
        const err = new Error(msg);
        Object.assign(err, data);
        return err;
      });
    static internalError = vi
      .fn()
      .mockImplementation((data: unknown, msg: string) => {
        const err = new Error(msg);
        Object.assign(err, { code: -32603, data });
        return err;
      });
    static methodNotFound = vi.fn().mockImplementation((method: string) => {
      const err = new Error(`Method not found: ${method}`);
      Object.assign(err, { code: -32601 });
      return err;
    });
    static resourceNotFound = vi.fn().mockImplementation((uri: string) => {
      const err = new Error(`Resource not found: ${uri}`);
      Object.assign(err, { code: -32002, data: { uri } });
      return err;
    });
  },
  PROTOCOL_VERSION: '1.0.0',
}));

vi.mock('@qwen-code/acp-bridge/ndJsonStream', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/acp-bridge/ndJsonStream')>();
  return {
    ...actual,
    ndJsonStream: vi.fn().mockReturnValue({}),
  };
});

const { mockCloseAcpOutput } = vi.hoisted(() => ({
  mockCloseAcpOutput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

vi.mock('./acp-output.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./acp-output.js')>()),
  createAcpOutput: vi.fn(() => ({
    stream: new WritableStream<Uint8Array>(),
    close: mockCloseAcpOutput,
  })),
}));

// Mock stream conversion
vi.mock('node:stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:stream')>();
  return {
    ...actual,
    Writable: { ...actual.Writable, toWeb: vi.fn().mockReturnValue({}) },
    Readable: { ...actual.Readable, toWeb: vi.fn().mockReturnValue({}) },
  };
});

const { mockExecuteBtwGeneration } = vi.hoisted(() => ({
  mockExecuteBtwGeneration: vi.fn(),
}));
vi.mock('./btw-generation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./btw-generation.js')>()),
  executeBtwGeneration: mockExecuteBtwGeneration,
}));

// Mock core dependencies
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>().then(
    (core) => ({
      DEFAULT_MAX_SUBAGENT_DEPTH: core.DEFAULT_MAX_SUBAGENT_DEPTH,
      DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES:
        core.DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES,
      DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH:
        core.DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
      DEFAULT_STOP_HOOK_BLOCK_CAP: core.DEFAULT_STOP_HOOK_BLOCK_CAP,
      DEFAULT_TOOL_OUTPUT_BATCH_BUDGET: core.DEFAULT_TOOL_OUTPUT_BATCH_BUDGET,
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD:
        core.DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
      DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES:
        core.DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
      DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD:
        core.DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
      DEFAULT_WEB_SEARCH_MAX_PER_SESSION:
        core.DEFAULT_WEB_SEARCH_MAX_PER_SESSION,
      DEFAULT_WEB_SEARCH_TIMEOUT_MS: core.DEFAULT_WEB_SEARCH_TIMEOUT_MS,
      FatalConfigError: core.FatalConfigError,
      GOAL_MAX_ACTIVE_MINUTES_CAP: core.GOAL_MAX_ACTIVE_MINUTES_CAP,
      GOAL_MAX_TURNS_CAP: core.GOAL_MAX_TURNS_CAP,
      MAX_WEB_SEARCH_MAX_PER_SESSION: core.MAX_WEB_SEARCH_MAX_PER_SESSION,
      MAX_WEB_SEARCH_TIMEOUT_MS: core.MAX_WEB_SEARCH_TIMEOUT_MS,
      OutputFormat: core.OutputFormat,
      SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT:
        core.SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
      getErrorMessage: core.getErrorMessage,
      ideContextStore: core.ideContextStore,
    }),
  )),
  QWEN_DIR: '.qwen',
  BTW_MAX_INPUT_LENGTH: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).BTW_MAX_INPUT_LENGTH,
  getModelsForProviderProtocol: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).getModelsForProviderProtocol,
  resolveModelSelectionAuthType: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).resolveModelSelectionAuthType,
  resolveModelProtocol: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).resolveModelProtocol,
  tryResolveModelProtocol: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).tryResolveModelProtocol,

  Config: (await importOriginal<typeof import('@qwen-code/qwen-code-core')>())
    .Config,
  SessionSourceService: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).SessionSourceService,
  SessionSourceError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).SessionSourceError,
  BranchPointInvalidError: class BranchPointInvalidError extends Error {
    constructor(readonly recordId: string) {
      super(`Invalid or inactive branch point: ${recordId}`);
    }
  },
  SessionForkSourceUnavailableError: class SessionForkSourceUnavailableError extends Error {
    constructor(readonly sessionId: string) {
      super(`Source session not found or empty: ${sessionId}`);
    }
  },
  INVOCATION_CONTEXT_META_KEY: 'qwen-code/invocation',
  registerSession: mockRegisterSession,
  getLastPeerInboxFailure: () => mockGetLastPeerInboxFailure(),
  PRIVATE_ACP_CAPABILITY_ENV: 'QWEN_CODE_PRIVATE_ACP_CAPABILITY',
  PRIVATE_PARENT_CAPABILITY_META_KEY: 'qwen-code/private-parent-capability',
  parseInvocationContext: vi.fn(
    (await importOriginal<typeof import('@qwen-code/qwen-code-core')>())
      .parseInvocationContext,
  ),
  isTurnResultRecordPayload: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isTurnResultRecordPayload,
  // The real listing: the workspace hooks status is built from it.
  buildHooksListing: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).buildHooksListing,
  RUNTIME_SNAPSHOT_PREFIX: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).RUNTIME_SNAPSHOT_PREFIX,
  stripRuntimeSnapshotPrefix: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).stripRuntimeSnapshotPrefix,
  SESSION_ARTIFACT_PERSISTENCE_VERSION: 2,
  GOAL_STATE_VERSION: 2,
  // The real helper: the goal get/clear fallbacks return its exact shape and
  // the assertions below compare against it.
  emptyGoalSnapshot: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).emptyGoalSnapshot,
  // The real predicate: the auth preflight cell must agree with the session
  // validators on what counts as a configured Vertex project.
  hasVertexProjectConfigured: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).hasVertexProjectConfigured,
  // The real class: `acpAgent` narrows on it with `instanceof`, so a stand-in
  // would make the goal get/clear fallbacks untestable.
  GoalPersistenceUnavailableError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).GoalPersistenceUnavailableError,
  parseGoalControlRequest: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).parseGoalControlRequest,
  // The real classes for the same reason as above: `mapGoalControlError`
  // narrows on them with `instanceof`, and a stand-in (or an omission, which
  // resolves to undefined) makes every conflict/transition branch throw before
  // it can be asserted.
  GoalConflictError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).GoalConflictError,
  GoalInvalidTransitionError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).GoalInvalidTransitionError,
  SessionIdCaseConflictError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).SessionIdCaseConflictError,
  // The real helpers: `history-replay-page` is not mocked and calls them to
  // compute the restore skip set when a replay is not suppress-driven.
  lastHistoryContentFromRecords: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).lastHistoryContentFromRecords,
  restorableAskUserQuestionCallIds: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).restorableAskUserQuestionCallIds,
  normalizeEventPayload: vi.fn((payload: unknown) =>
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    Array.isArray((payload as { changes?: unknown }).changes)
      ? payload
      : undefined,
  ),
  normalizeSnapshotPayload: vi.fn((payload: unknown) =>
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    Array.isArray((payload as { artifacts?: unknown }).artifacts)
      ? payload
      : undefined,
  ),
  initializeTelemetry: vi.fn().mockResolvedValue(undefined),
  addDaemonRequestAttribute: mockAddDaemonRequestAttribute,
  restoreWorktreeContext: mockRestoreWorktreeContext,
  observeToolResultBoundary: vi.fn(() => false),
  toolResultArtifactState: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).toolResultArtifactState,
  toolResultPartDiagnosticValues: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).toolResultPartDiagnosticValues,
  preloadContentGenerator: mockPreloadContentGenerator,
  isTerminalWorkflowStatus: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isTerminalWorkflowStatus,
  getWorkflowTaskMutationKey: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).getWorkflowTaskMutationKey,
  tryWithWorkflowTaskMutation: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).tryWithWorkflowTaskMutation,
  listSavedWorkflows: mockListSavedWorkflows,
  resolveSavedWorkflowScript: mockResolveSavedWorkflowScript,
  extractAndStripMeta: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).extractAndStripMeta,
  listWorkflowSnapshots: mockListWorkflowSnapshots,
  claimInterruptedWorkflowRuns: mockClaimInterruptedWorkflowRuns,
  claimInterruptedWorkflowRun: mockClaimInterruptedWorkflowRun,
  readWorkflowSnapshot: mockReadWorkflowSnapshot,
  readWorkflowCheckpoint: mockReadWorkflowCheckpoint,
  isWorkflowRunId: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isWorkflowRunId,
  snapshotArgsUnavailable: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).snapshotArgsUnavailable,
  WorkflowJournalUnavailableError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).WorkflowJournalUnavailableError,
  WorkflowCheckpointUnwritableError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).WorkflowCheckpointUnwritableError,
  createDebugLogger: () => mockDebugLogger,
  extractDaemonTraceContext: mockExtractDaemonTraceContext,
  withDaemonSpan: mockWithDaemonSpan,
  registerAcpEventLoopLagGauge: vi.fn(),
  startEventLoopLagMonitor: vi.fn(() => ({
    snapshot: vi.fn(() => ({
      meanMs: 0,
      p50Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    })),
    dispose: vi.fn(),
  })),
  APPROVAL_MODE_INFO: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).APPROVAL_MODE_INFO,
  APPROVAL_MODES: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).APPROVAL_MODES,
  applyReasoningEffort: (
    config: {
      setReasoningEffort(effort: string | undefined): void;
      getReasoningEffort(): string | undefined;
    },
    effort: string | undefined,
  ) => {
    config.setReasoningEffort(effort);
    return config.getReasoningEffort() === effort;
  },
  REASONING_EFFORT_TIERS: ['low', 'medium', 'high', 'xhigh', 'max'],
  clampReasoningEffort: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).clampReasoningEffort,
  getGptReasoningCapabilities: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).getGptReasoningCapabilities,
  isReasoningEffortPlaceholder: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isReasoningEffortPlaceholder,
  isOpenRouterHostname: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isOpenRouterHostname,
  // The real parser: `model-configuration` gates every reasoning control on it,
  // and a stand-in would decide capability validity differently from the wire.
  parseModelReasoningCapabilities: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).parseModelReasoningCapabilities,
  // The real enum: the reload approval-mode fold reaches beyond YOLO
  // (ApprovalMode.AUTO), and a partial shape leaves the other members
  // undefined at runtime.
  ApprovalMode: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).ApprovalMode,
  isGatedMcpScope: (scope: unknown) =>
    scope === 'project' || scope === 'workspace',
  matchesAnyServerPattern: (name: string, patterns: string[] | undefined) =>
    patterns?.includes(name) ?? false,
  mcpServerRequiresOAuth: mockMcpServerRequiresOAuth,
  AuthType: {
    QWEN_OAUTH: 'qwen-oauth',
    QWEN_SUBSCRIPTION: 'qwen-subscription',
    USE_OPENAI: 'openai',
    USE_OPENAI_RESPONSES: 'openai-responses',
    USE_ANTHROPIC: 'anthropic',
    USE_GEMINI: 'gemini',
    USE_VERTEX_AI: 'vertex-ai',
  },
  ToolNames: {
    AGENT: 'agent',
    SKILL: 'skill',
    WORKFLOW: 'workflow',
    CREATE_SUB_SESSION: 'create_sub_session',
    SEND_MESSAGE: 'send_message',
    SHELL: 'run_shell_command',
    MONITOR: 'monitor',
  },
  ToolErrorType: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).ToolErrorType,
  FORK_SUBAGENT_TYPE: 'fork',
  IMAGE_CAPABILITY: Object.freeze({
    autoHandlesWrongModel: true,
    maxBytes: 10380902,
    maxImagesPerTurn: 4,
  }),
  SESSION_TRANSCRIPT_MAX_LIMIT: 500,
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES: 4 * 1024 * 1024,
  InvalidSessionTranscriptCursorError: class InvalidSessionTranscriptCursorError extends Error {},
  InvalidSessionTranscriptTurnAnchorError: class InvalidSessionTranscriptTurnAnchorError extends Error {},
  SessionTranscriptSnapshotUnavailableError: class SessionTranscriptSnapshotUnavailableError extends Error {},
  SessionTranscriptTooLargeError: class SessionTranscriptTooLargeError extends Error {
    constructor(
      readonly sessionId: string,
      readonly snapshotSize: number,
      readonly maxBytes: number,
    ) {
      super('Transcript snapshot is too large');
    }
  },
  SessionTranscriptPageTooLargeError: class SessionTranscriptPageTooLargeError extends Error {
    constructor(
      readonly sessionId: string,
      readonly pageBytes: number,
      readonly maxBytes: number,
    ) {
      super('Transcript page is too large');
    }
  },
  encodeSessionTranscriptCursor: vi.fn((state: unknown) =>
    Buffer.from(JSON.stringify(state), 'utf8').toString('base64url'),
  ),
  SessionTranscriptReader: vi.fn(),
  isReplayTurnStartType: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isReplayTurnStartType,
  parseGoalSnapshotV2: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).parseGoalSnapshotV2,
  parseGoalStateCause: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).parseGoalStateCause,
  findBoundaryAtOrBefore: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).findBoundaryAtOrBefore,
  ALL_PROVIDERS: [
    {
      id: 'deepseek',
      label: 'DeepSeek API Key',
      description: 'Quick setup for DeepSeek',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com',
      envKey: 'DEEPSEEK_API_KEY',
      models: [{ id: 'deepseek-chat' }],
      modelsEditable: true,
      modelNamePrefix: 'DeepSeek',
      uiGroup: 'third-party',
    },
  ],
  findProviderById: vi.fn((id: string) => {
    if (id === 'deepseek') {
      return {
        id: 'deepseek',
        label: 'DeepSeek API Key',
        description: 'Quick setup for DeepSeek',
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com',
        envKey: 'DEEPSEEK_API_KEY',
        models: [{ id: 'deepseek-chat' }],
        modelsEditable: true,
        modelNamePrefix: 'DeepSeek',
        uiGroup: 'third-party',
      };
    }
    if (id === 'custom-openai-compatible') {
      return {
        id: 'custom-openai-compatible',
        label: 'Custom Provider',
        description: 'Manually connect a custom provider',
        protocol: 'openai',
        protocolOptions: ['openai', 'anthropic', 'gemini'],
        baseUrl: undefined,
        envKey: (protocol: string, baseUrl: string) =>
          `QWEN_CUSTOM_API_KEY_${protocol}_${baseUrl.replace(
            /[^A-Za-z0-9]/g,
            '_',
          )}`,
        models: undefined,
        modelsEditable: true,
        modelNamePrefix: '',
        uiGroup: 'third-party',
        ownsModel: (model: { envKey?: string }) =>
          typeof model.envKey === 'string' &&
          model.envKey.startsWith('QWEN_CUSTOM_API_KEY_'),
        mergeModelsByIdentity: true,
      };
    }
    return undefined;
  }),
  getDefaultBaseUrlForProtocol: vi.fn(() => 'https://api.openai.com/v1'),
  getDefaultModelIds: vi.fn(
    (provider: { models?: Array<{ id: string }> }) =>
      provider.models?.map((model) => model.id) ?? [],
  ),
  resolveBaseUrl: vi.fn(
    (
      provider: { baseUrl?: string | Array<{ url: string }> },
      selectedBaseUrl?: string,
    ) =>
      typeof provider.baseUrl === 'string'
        ? provider.baseUrl
        : Array.isArray(provider.baseUrl)
          ? (provider.baseUrl[0]?.url ?? selectedBaseUrl ?? '')
          : (selectedBaseUrl ?? ''),
  ),
  resolveOwnsModel: vi.fn(
    (provider: {
      envKey: string;
      ownsModel?: (model: { envKey?: string }) => boolean;
    }) =>
      provider.ownsModel ??
      ((model: { envKey?: string }) => model.envKey === provider.envKey),
  ),
  findExistingProviderModels: vi.fn(
    (
      provider: {
        envKey?: string | ((...args: unknown[]) => string);
        protocol: string;
        protocolOptions?: string[];
        ownsModel?: (model: { envKey?: string }) => boolean;
      },
      modelProviders: Record<string, unknown> | undefined,
    ) => {
      const ownsModel =
        provider.ownsModel ??
        (typeof provider.envKey === 'string'
          ? (model: { envKey?: string }) => model.envKey === provider.envKey
          : undefined);
      if (!ownsModel || !modelProviders) return undefined;
      const protocols =
        provider.protocolOptions && provider.protocolOptions.length > 0
          ? provider.protocolOptions
          : [provider.protocol];
      for (const protocol of protocols) {
        const raw = modelProviders[protocol];
        if (!Array.isArray(raw)) continue;
        const models = raw.filter(
          (m): m is { id: string; envKey?: string } =>
            typeof m === 'object' &&
            m !== null &&
            typeof (m as { id?: unknown }).id === 'string' &&
            ownsModel(m),
        );
        if (models.length > 0) return { protocol, models };
      }
      return undefined;
    },
  ),
  ExtensionManager: vi.fn().mockImplementation(() => ({
    refreshCache: mockExtensionManagerState.refreshCache,
    getLoadedExtensions: vi.fn(() => mockExtensionManagerState.extensions),
    getExtensionSettingsPathOptions:
      mockExtensionManagerState.getExtensionSettingsPathOptions,
  })),
  ExtensionSettingScope: {
    USER: 'user',
    WORKSPACE: 'workspace',
  },
  getScopedEnvContents: vi.fn().mockResolvedValue({}),
  updateSetting: vi.fn().mockResolvedValue(undefined),
  HookEventName: {
    PreToolUse: 'PreToolUse',
    PostToolUse: 'PostToolUse',
    PostToolUseFailure: 'PostToolUseFailure',
    PostToolBatch: 'PostToolBatch',
    Notification: 'Notification',
    UserPromptSubmit: 'UserPromptSubmit',
    UserPromptExpansion: 'UserPromptExpansion',
    SessionStart: 'SessionStart',
    Stop: 'Stop',
    SubagentStart: 'SubagentStart',
    SubagentStop: 'SubagentStop',
    PreCompact: 'PreCompact',
    PostCompact: 'PostCompact',
    SessionEnd: 'SessionEnd',
    PermissionRequest: 'PermissionRequest',
    PermissionDenied: 'PermissionDenied',
    StopFailure: 'StopFailure',
    TodoCreated: 'TodoCreated',
    TodoCompleted: 'TodoCompleted',
    MessageDisplay: 'MessageDisplay',
    InstructionsLoaded: 'InstructionsLoaded',
  },
  buildInstallPlan: vi.fn((provider, inputs) => {
    const authType = inputs.protocol ?? provider.protocol;
    const envKey =
      typeof provider.envKey === 'function'
        ? provider.envKey(authType, inputs.baseUrl)
        : provider.envKey;
    return {
      providerId: provider.id,
      authType,
      env: { [envKey]: inputs.apiKey },
      modelSelection: { modelId: inputs.modelIds[0] },
    };
  }),
  applyProviderInstallPlan: vi.fn().mockResolvedValue({
    updatedModelProviders: {},
  }),
  uiTelemetryService: {
    removeSession: vi.fn(),
    getMetricsForSession: vi.fn(),
  },
  MAIN_SOURCE: 'main',
  runManagedRememberByAgent: mockRunManagedRememberByAgent,
  runManagedAutoMemoryDream: mockRunManagedAutoMemoryDream,
  refreshMemoryInstruction: vi.fn(
    async (config: {
      refreshHierarchicalMemory?: () => Promise<void>;
      getLlmClient?: () =>
        | { refreshSystemInstruction?: () => Promise<void> }
        | undefined;
    }) => {
      try {
        await config.refreshHierarchicalMemory?.();
      } catch {
        // Best-effort, matching the real helper.
      }
      try {
        await config.getLlmClient?.()?.refreshSystemInstruction?.();
      } catch {
        // Best-effort, matching the real helper.
      }
    },
  ),
  clearCachedCredentialFile: vi.fn(),
  getAllMemoryFilenames: vi.fn(() => ['QWEN.md', 'AGENTS.md']),
  getAutoMemoryRoot: vi.fn(
    (projectRoot: string) => `${projectRoot}/.qwen/memory`,
  ),
  getUserAutoMemoryRoot: vi.fn(() => '/tmp/user-memory'),
  QwenOAuth2Event: {},
  qwenOAuth2Events: { on: vi.fn(), off: vi.fn() },
  MCPDiscoveryState: {
    NOT_STARTED: 'not_started',
    IN_PROGRESS: 'in_progress',
    COMPLETED: 'completed',
  },
  MCPServerStatus: {
    DISCONNECTED: 'disconnected',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
  },
  ToolRegistry: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).ToolRegistry,
  MCPOAuthTokenStorage: vi.fn().mockImplementation(() => ({
    getCredentials: vi.fn().mockResolvedValue(null),
  })),
  // SkillError is referenced by status.ts's `mapDomainErrorToErrorKind`
  // helper for `instanceof` classification. The mock must surface it as
  // a real class so that `instanceof` works inside the helper.
  SkillError: class SkillError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  },
  // The real helper: `isInactiveExtensionSkill` resolves a registry-qualified
  // skill back to the authored spelling the manifest keys on through it. A
  // mock that omits the export does not fail to compile — it throws at the
  // call, and `buildWorkspaceSkillsStatus` swallows that into an error cell,
  // so the whole skills list degrades to empty.
  authoredSkillName: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).authoredSkillName,
  // `buildWorkspaceSkillsStatus` de-duplicates the inactive-extension manifest
  // against the registry rows by qualifying the authored name. Same failure
  // mode as above: an omitted export throws at the call and empties the list.
  qualifySkillName: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).qualifySkillName,
  // `lookupSkillDisablement` resolves which settings entry blocks a skill
  // through it, so the ACP skill rows need the shipped normalization too.
  // Same failure mode as above: an omitted export throws at the call and
  // empties the list.
  skillRestrictionNames: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).skillRestrictionNames,
  getMCPDiscoveryState: vi.fn().mockReturnValue('completed'),
  getMCPServerStatus: vi.fn().mockReturnValue('connected'),
  MCPServerConfig: vi.fn().mockImplementation((...args: unknown[]) => ({
    _args: args,
  })),
  McpTransportPool: vi.fn().mockImplementation(() => ({
    drainAll: mockMcpPoolDrainAll,
    getSnapshot: mockMcpPoolGetSnapshot,
    releaseSession: vi.fn(),
    restartByName: vi.fn().mockResolvedValue([]),
    getBudget: vi.fn().mockReturnValue(undefined),
  })),
  POOLED_TRANSPORTS_DEFAULT: new Set(['stdio', 'websocket']),
  WorkspaceMcpBudget: vi.fn().mockImplementation(() => ({
    getReservedCount: vi.fn().mockReturnValue(0),
    getBudget: vi.fn().mockReturnValue(undefined),
    getMode: vi.fn().mockReturnValue('off'),
    getRefusedServerNames: vi.fn().mockReturnValue([]),
  })),
  MCP_BUDGET_WARN_FRACTION: 0.75,
  SessionService: vi.fn(),
  SESSION_WRITER_RPC_CODES: {
    session_writer_conflict: -32020,
    session_writer_lost: -32021,
    session_transcript_changed: -32022,
    session_writer_unavailable: -32023,
  },
  SessionWriterUnavailableError: class SessionWriterUnavailableError extends Error {
    readonly rpcCode = -32023;
    readonly errorKind = 'session_writer_unavailable';
  },
  computeUniqueBranchTitle: vi.fn(async (baseName: string) => `${baseName}(1)`),
  // The real helper: the route tests below must exercise the shipped
  // normalization, not a copy that can silently drift from it.
  normalizeDerivedBranchTitle: vi.fn(
    (await importOriginal<typeof import('@qwen-code/qwen-code-core')>())
      .normalizeDerivedBranchTitle,
  ),
  Storage: Object.assign(
    class extends (
      await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
    ).Storage {},
    {
      getGlobalQwenDir: vi.fn(() => '/tmp/qwen-global-test'),
      getGlobalTempDir: vi.fn(() => '/tmp/qwen-global-temp'),
      getUserExtensionsDir: vi.fn(() => '/tmp/qwen-extensions'),
      getUserWorkflowsDir: vi.fn(() => '/home/test/.qwen/workflows'),
      getRuntimeBaseDir: vi.fn(() => '/tmp/qwen-runtime-test'),
      runWithResolvedRuntimeBaseDir: vi.fn(
        (_runtimeBaseDir: string, operation: () => unknown) => operation(),
      ),
      runWithRuntimeBaseDir: vi.fn(
        (
          _runtimeBaseDir: string,
          _sessionId: string | undefined,
          operation: () => unknown,
        ) => operation(),
      ),
    },
  ),
  parseRule: vi.fn((raw: string) => {
    const trimmed = raw.trim();
    const openParen = trimmed.indexOf('(');
    if (openParen === -1) {
      return { raw: trimmed, toolName: trimmed };
    }
    return {
      raw: trimmed,
      toolName: trimmed.slice(0, openParen).trim(),
      ...(trimmed.endsWith(')')
        ? { specifier: trimmed.slice(openParen + 1, -1) }
        : { invalid: true }),
    };
  }),
  parse: vi.fn((yaml: string) => {
    const record: Record<string, unknown> = {};
    for (const line of yaml.split('\n')) {
      const match = line.match(/^([^:#]+):\s*(.*)$/);
      if (!match) continue;
      const value = match[2].trim();
      record[match[1].trim()] =
        value === 'true' ? true : value === 'false' ? false : value;
    }
    return record;
  }),
  stringify: vi.fn((record: Record<string, unknown>) =>
    Object.entries(record)
      .map(([key, value]) => `${key}: ${String(value)}`)
      .join('\n'),
  ),
  SESSION_TITLE_MAX_LENGTH: 200,
  tokenLimit: vi.fn().mockReturnValue(128_000),
  buildBackgroundEntryLabel: vi.fn(
    (entry: { description: string; subagentType?: string }) =>
      entry.subagentType
        ? `${entry.subagentType}: ${entry.description}`
        : entry.description,
  ),
  getSubagentSessionDir: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).getSubagentSessionDir,
  MAX_RETAINED_TERMINAL_AGENTS: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).MAX_RETAINED_TERMINAL_AGENTS,
  readAgentMeta: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).readAgentMeta,
  readAgentMetaAsync: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).readAgentMetaAsync,
  sanitizeFilenameComponent: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).sanitizeFilenameComponent,
  SessionStartSource: {
    Startup: 'startup',
    Resume: 'resume',
    Branch: 'branch',
    Clear: 'clear',
    Compact: 'compact',
  },
  SessionEndReason: {
    PromptInputExit: 'prompt_input_exit',
    Other: 'other',
  },
  // T2.8: error classes used by runtime MCP add/remove ext-method handlers
  McpBudgetWouldExceedError: class McpBudgetWouldExceedError extends Error {
    readonly code = 'mcp_budget_would_exceed' as const;
    readonly serverName: string;
    constructor(serverName: string) {
      super(`Adding '${serverName}' would exceed workspace MCP budget`);
      this.name = 'McpBudgetWouldExceedError';
      this.serverName = serverName;
    }
  },
  McpServerSpawnFailedError: class McpServerSpawnFailedError extends Error {
    readonly code = 'mcp_server_spawn_failed' as const;
    readonly serverName: string;
    readonly details: Record<string, unknown>;
    constructor(serverName: string, details: Record<string, unknown>) {
      super(`Failed to spawn MCP server '${serverName}'`);
      this.name = 'McpServerSpawnFailedError';
      this.serverName = serverName;
      this.details = details;
    }
  },
  InvalidMcpConfigError: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).InvalidMcpConfigError,
  sessionIdContext: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).sessionIdContext,
}));

const { mockHistoryReplay } = vi.hoisted(() => ({
  mockHistoryReplay: vi.fn(),
}));
const { mockHistoryReplayPage } = vi.hoisted(() => ({
  mockHistoryReplayPage: vi.fn(),
}));
const { mockHistoryV2GoalBootstrap } = vi.hoisted(() => ({
  mockHistoryV2GoalBootstrap: vi.fn(),
}));
const { mockRenderPreparedGoalUpdate } = vi.hoisted(() => ({
  mockRenderPreparedGoalUpdate: vi.fn(),
}));
type MockPendingToolCall = {
  callId: string;
  toolName: string;
  timestamp?: string;
  recordId: string;
};
const { mockHistoryPendingToolCalls } = vi.hoisted(() => ({
  mockHistoryPendingToolCalls: vi.fn((): MockPendingToolCall[] => []),
}));
vi.mock('./session/history-replayer.js', () => {
  const HistoryReplayer = Object.assign(
    vi.fn().mockImplementation(
      (context: {
        cumulativeUsage: {
          promptTokens: number;
          cachedTokens: number;
          candidateTokens: number;
          apiTimeMs: number;
        };
      }) => ({
        replay: (
          messages: unknown,
          gaps: unknown,
          options: Record<string, unknown>,
        ) =>
          Object.keys(options).length === 0
            ? mockHistoryReplay(context, messages, gaps)
            : mockHistoryReplay(context, messages, gaps, options),
        replayPage: (messages: unknown, options: unknown) =>
          mockHistoryReplayPage(context, messages, options),
        getPendingToolCalls: () => mockHistoryPendingToolCalls(),
        getReplayState: () => ({
          v: 1,
          pendingToolCalls: mockHistoryPendingToolCalls().map((call) => ({
            callId: call.callId,
            toolName: call.toolName,
            sourceRecordId: call.recordId,
            ...(call.timestamp ? { sourceTimestamp: call.timestamp } : {}),
          })),
          cumulativeUsage: { ...context.cumulativeUsage },
        }),
      }),
    ),
    { v2GoalBootstrap: mockHistoryV2GoalBootstrap },
  );
  return { HistoryReplayer };
});
vi.mock('./session/recovered-goal-update.js', () => ({
  renderPreparedGoalUpdate: mockRenderPreparedGoalUpdate,
}));

vi.mock('./runtimeOutputDirContext.js', () => ({
  runWithAcpRuntimeOutputDir: vi.fn(
    async <T>(
      _settings: unknown,
      _cwd: string,
      fn: () => T | Promise<T>,
    ): Promise<T> => fn(),
  ),
}));

vi.mock('./service/filesystem.js', () => ({
  AcpFileSystemService: vi.fn(),
}));
vi.mock('../config/settings.js', async (importOriginal) => {
  const loadSettings = vi.fn();
  const { resolveMcpDisableSettingScope } =
    await importOriginal<typeof import('../config/settings.js')>();
  return {
    getOperatorTrustSettings: (settings: LoadedSettings) => {
      let enabled: boolean | undefined;
      for (const scope of ['SystemDefaults', 'User', 'System']) {
        enabled =
          settings.forScope?.(
            scope as import('../config/settings.js').SettingScope,
          )?.settings.security?.folderTrust?.enabled ?? enabled;
      }
      return { security: { folderTrust: { enabled } } };
    },
    SettingScope: {
      User: 'User',
      Workspace: 'Workspace',
      System: 'System',
      SystemDefaults: 'SystemDefaults',
    },
    loadSettings,
    resolveMcpDisableSettingScope,
    readSettingsSnapshot: vi.fn((cwd: string) => loadSettings(cwd)),
    reloadEnvironment: vi.fn(() => ({ updatedKeys: [], removedKeys: [] })),
  };
});
const userSettingsPath = '/home/test/.qwen/settings.json';

// Passthrough: the real cache would serve the first mockReturnValue to every
// later same-cwd call, breaking tests that re-point loadSettings per call.
vi.mock('../config/settings-cache.js', async () => {
  const settings = await import('../config/settings.js');
  return {
    loadSettingsCached: (
      cwd: string,
      options?: { skipLoadEnvironment?: boolean },
    ) => {
      const loaded = options
        ? settings.loadSettings(cwd, options)
        : settings.loadSettings(cwd);
      if (loaded && !loaded.user) {
        Object.assign(loaded, {
          user: { path: userSettingsPath, settings: {}, originalSettings: {} },
        });
      }
      return loaded;
    },
  };
});
vi.mock('../config/loadedSettingsAdapter.js', () => ({
  createLoadedSettingsAdapter: vi.fn((settings: unknown) => {
    (settings as Record<string, unknown>)['getValue'] = vi.fn();
    return settings;
  }),
}));
vi.mock(
  '@qwen-code/qwen-code-core/telemetry/loggers.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/telemetry/loggers.js')
    >()),
    logUserFeedback: vi.fn(),
  }),
);
vi.mock('../config/config.js', async () => {
  const { APPROVAL_MODES, ApprovalMode } = await import(
    '@qwen-code/qwen-code-core'
  );
  return {
    loadCliConfig: vi.fn(),
    buildDisabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
    buildEnabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
    // Mirror the real boot parser (trim, lowercase, legacy aliases, lookup
    // against the live APPROVAL_MODES array) so the reload fold's
    // boot-equivalence sees the same spelling rules — and the same array a
    // test splices — as the real module.
    parseApprovalModeValue: (value: string) => {
      const normalized = value.trim().toLowerCase();
      const canonical =
        normalized === 'auto_edit' || normalized === 'autoedit'
          ? ApprovalMode.AUTO_EDIT
          : normalized;
      const approvalMode = (APPROVAL_MODES as readonly string[]).find(
        (mode) => mode === canonical,
      );
      if (approvalMode === undefined) {
        throw new Error(`Invalid approval mode: ${value}.`);
      }
      return approvalMode;
    },
    SessionIdConflictError: class SessionIdConflictError extends Error {
      sessionId: string;
      constructor(sessionId: string, message: string) {
        super(message);
        this.name = 'SessionIdConflictError';
        this.sessionId = sessionId;
      }
    },
  };
});
vi.mock('../ui/commands/contextCommand.js', () => ({
  collectContextData: vi.fn().mockResolvedValue({
    modelName: 'm',
    showDetails: true,
    contextWindowSize: 128000,
    apiTotalTokens: 1000,
    apiCachedTokens: 200,
    systemPromptTokens: 500,
    allToolsTokens: 300,
    displayBuiltinToolsTokens: 100,
    displayMcpToolsTokens: 200,
    skillToolDefinitionTokens: 0,
    loadedSkillBodiesTokens: 0,
    memoryFilesTokens: 50,
    breakdown: { instructionFiles: 30, memoryFiles: 20 },
    instructionFiles: [{ path: 'QWEN.md', tokens: 30 }],
    categories: [],
    builtinTools: [],
    mcpTools: [],
    memoryFiles: [],
    skills: [],
  }),
  formatContextUsageText: vi
    .fn()
    .mockReturnValue('## Context Usage\nformatted'),
}));
vi.mock('./session/Session.js', () => {
  const SessionMock = vi.fn();
  // The agent's active-work reporter walks every live Session on a timer, so
  // even tests that never look at reporting need this to exist on instances.
  SessionMock.prototype.collectActiveWorkHolds = () => [];
  SessionMock.prototype.getBackgroundTurn = () => undefined;
  SessionMock.prototype.takeQueuedPeerDeliveries = () => [];
  return {
    Session: SessionMock,
    // Awaited by every session creation before the session is published.
    registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
    buildAvailableCommandsSnapshot: vi.fn().mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    }),
  };
});
vi.mock('../i18n/languageUtils.js', () => ({
  updateOutputLanguageFile: vi.fn(),
  writeOutputLanguageAndRegisterPath: vi.fn(
    (
      _value: string,
      config?: {
        getOutputLanguageFilePath(): string | undefined;
        setOutputLanguageFilePath(p: string): void;
      } | null,
    ) => {
      const p = config?.getOutputLanguageFilePath();
      if (!p) {
        config?.setOutputLanguageFilePath('/mock/.qwen/output-language.md');
      }
    },
  ),
  getOutputLanguageFilePath: vi
    .fn()
    .mockReturnValue('/mock/.qwen/output-language.md'),
  resolveOutputLanguage: vi.fn((v: string | null | undefined) => v ?? 'auto'),
  resolveOutputLanguageOrPreserveAuto: vi.fn(
    (v: string | null | undefined) => v ?? 'auto',
  ),
  OUTPUT_LANGUAGE_AUTO: 'auto',
}));
vi.mock('../i18n/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../i18n/index.js')>();
  return {
    ...actual,
    setLanguageAsync: vi.fn().mockResolvedValue(undefined),
    getCurrentLanguage: vi.fn().mockReturnValue('zh'),
  };
});

import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '../config/settings.js';
import {
  isMcpServerExcluded,
  isSdkMcpServerConfig,
  isWildcardExemptFirstPartyMcpServer,
  matchesAnyServerPattern,
} from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import type { CliArgs } from '../config/config.js';
import type { MCPServerConfig, Config } from '@qwen-code/qwen-code-core';
import {
  SessionService,
  mcpServerRequiresOAuth,
  ToolRegistry,
} from '@qwen-code/qwen-code-core';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { loadSettings } from '../config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session, buildAvailableCommandsSnapshot } from './session/Session.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support — channel_loop security', () => {
  let capturedAgentFactory:
    | ((conn: AgentSideConnectionLike) => AgentLike)
    | undefined;

  type AgentSideConnectionLike = {
    closed: Promise<void>;
    extNotification?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<void>;
  };
  type AgentLike = {
    initialize: (args: Record<string, unknown>) => Promise<unknown>;
    authenticate: (args: { methodId: string }) => Promise<void>;
    newSession: (args: Record<string, unknown>) => Promise<unknown>;
    loadSession: (args: Record<string, unknown>) => Promise<unknown>;
    unstable_resumeSession: (args: Record<string, unknown>) => Promise<unknown>;
    setSessionConfigOption: (args: Record<string, unknown>) => Promise<unknown>;
    beginManagedShutdown: () => {
      configs: Config[];
      writerShutdown: Promise<void>;
    };
    prompt: (args: Record<string, unknown>) => Promise<unknown>;
    cancel: (args: { sessionId: string }) => Promise<void>;
    extMethod: (
      method: string,
      args: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  };

  let mockConfig: Config;
  let processExitSpy: MockInstance<typeof process.exit>;
  let stdinDestroySpy: MockInstance<typeof process.stdin.destroy>;
  let stdoutDestroySpy: MockInstance<typeof process.stdout.destroy>;

  const mockArgv = {} as CliArgs;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'];
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    mockExtractDaemonTraceContext.mockReturnValue(undefined);
    mockMcpApprovals.getState.mockReturnValue('approved');
    mockMcpApprovals.setState.mockResolvedValue(undefined);
    mockConnectionState.reset();
    mockRunExitCleanup.mockResolvedValue(undefined);
    mockMcpPoolDrainAll
      .mockReset()
      .mockResolvedValue({ drained: 0, forced: 0, errors: [] });
    mockMcpPoolGetSnapshot.mockReset().mockReturnValue({
      total: 0,
      subprocessCount: 0,
      byName: {},
    });
    mockExtensionManagerState.extensions = [];
    mockExtensionManagerState.refreshCache.mockResolvedValue(undefined);
    mockRunManagedAutoMemoryDream.mockReset();
    mockRunManagedRememberByAgent.mockReset();
    mockExecuteGeneration.mockReset();
    mockExecuteBtwGeneration.mockReset();
    mcpServerRequiresOAuth.clear();
    mockHistoryPendingToolCalls.mockReturnValue([]);
    capturedAgentFactory = undefined;

    // Override AgentSideConnection mock to capture factory
    vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
      capturedAgentFactory = factory as typeof capturedAgentFactory;
      return {
        get closed() {
          return mockConnectionState.promise;
        },
      } as unknown as InstanceType<typeof AgentSideConnection>;
    });

    mockConfig = {
      hasNonFirstPartyMcpServerConfig: vi.fn().mockReturnValue(false),
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
        getProjectDir: vi.fn().mockReturnValue('/tmp'),
      },
      initialize: vi.fn().mockResolvedValue(undefined),
      closeSessionWriter: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('test-model'),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
        syncAfterAuthRefresh: vi.fn(),
        getGenerationConfig: vi.fn().mockReturnValue({}),
      }),
      reloadModelProvidersConfig: vi.fn(),
      syncModelSelection: vi.fn(),
      getModelProvidersConfig: vi.fn(),
      getProviderProtocolConfig: vi.fn().mockReturnValue({}),
      getBareMode: vi.fn().mockReturnValue(false),
      getShellExecutionSandbox: vi.fn().mockReturnValue(undefined),
      setImageModel: vi.fn(),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getWorkspaceContext: vi.fn().mockReturnValue({}),
      getDebugMode: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());

    processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    stdinDestroySpy = vi
      .spyOn(process.stdin, 'destroy')
      .mockImplementation(() => process.stdin);
    stdoutDestroySpy = vi
      .spyOn(process.stdout, 'destroy')
      .mockImplementation(() => process.stdout);
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'];
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    processExitSpy.mockRestore();
    stdinDestroySpy.mockRestore();
    stdoutDestroySpy.mockRestore();
  });

  function makeInnerConfig() {
    let providers: ReturnType<Config['getModelProvidersConfig']>;
    let protocols: ReturnType<Config['getProviderProtocolConfig']> = {};
    return {
      isWorkflowModeSupported: vi.fn(() => false),
      getWorkflowMode: vi.fn<Config['getWorkflowMode']>(() => ({
        requested: false,
        available: false,
        effective: false,
      })),
      initialize: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      closeSessionWriter: vi.fn().mockResolvedValue(undefined),
      setSessionWriterReclaimPolicy: vi.fn(),
      setSessionWriterTakeoverPolicy: vi.fn(),
      setSessionSource: vi.fn(),
      setArtifactSnapshotsEnabled: vi.fn(),
      setGoalProposalHostSupported: vi.fn(),
      setMcpAppHostSupported: vi.fn(),
      setSessionSourceServiceFactory: vi.fn(),
      setGeneratedUiStateServiceFactory: vi.fn(),
      registerSessionSourceTool: vi.fn().mockResolvedValue(undefined),
      getSessionSourceService: vi.fn(),
      getCronScheduler: vi.fn(),
      getSessionSourceType: vi.fn().mockReturnValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
        syncAfterAuthRefresh: vi.fn(),
      }),
      getModelProvidersConfig: vi.fn(() => providers),
      getProviderProtocolConfig: vi.fn(() => protocols),
      reloadModelProvidersConfig: vi.fn<Config['reloadModelProvidersConfig']>(
        (next, mapping) => {
          providers = next;
          protocols = mapping ?? protocols;
        },
      ),
      setImageModel: vi.fn(),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue('m'),
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
        getProjectDir: vi.fn().mockReturnValue('/tmp'),
        getProjectTempDir: vi
          .fn()
          .mockReturnValue('/tmp/qwen-test-project-tmp'),
        getWorkflowRunsDir: vi.fn().mockReturnValue('/tmp/workflows'),
      },
      getProjectRoot: vi.fn().mockReturnValue('/tmp'),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      // The session-registry seams. A hosted session registers a record of
      // its own when cross-session messaging is on; with it off none of
      // these is called, which is the state most of this suite runs in.
      getCliVersion: vi.fn().mockReturnValue('9.9.9'),
      trackSessionRegistration: vi.fn(),
      updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
      unregisterSessionRegistry: vi.fn().mockResolvedValue(undefined),
      reassertSessionRegistryRecord: vi.fn().mockResolvedValue(undefined),
      // Per-session folder-trust flag (security.folderTrust.enabled of the
      // admission workspace), bound once at Config construction. Default off;
      // bootRelocatableSession overrides it to reflect the fed workspace.
      getFolderTrust: vi.fn().mockReturnValue(false),
      isRestrictiveSandbox: vi.fn().mockReturnValue(false),
      relocateWorkingDirectory: vi.fn().mockResolvedValue({}),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getAvailableModels: vi.fn().mockReturnValue([]),
      getModes: vi.fn().mockReturnValue([]),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      setSessionWorkflowEnabledProvider: vi.fn(),
      getReasoningEffort: vi.fn().mockReturnValue(undefined),
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
      setReasoningEffort: vi.fn(),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getAuthType: vi.fn().mockReturnValue('api-key'),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getLlmClient: vi.fn().mockReturnValue({
        setTools: vi.fn().mockResolvedValue(undefined),
        refreshStartupContextReminder: vi.fn().mockResolvedValue(undefined),
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      }),
      getFileSystemService: vi.fn().mockReturnValue(undefined),
      getFileHistoryService: vi.fn(),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordSessionModel: vi.fn().mockResolvedValue(true),
        flush: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        hasWriteOwnership: vi.fn().mockReturnValue(false),
        runWithWriteBarrier: vi.fn(
          async <T>(operation: () => Promise<T>): Promise<T> => operation(),
        ),
      }),
      getSessionService: vi.fn(() => new SessionService('/tmp')),
      hasSessionWriteOwnership: vi.fn().mockReturnValue(false),
      getSessionRuntimeBaseDir: vi.fn().mockReturnValue('/runtime-a'),
      getPlansDir: vi.fn().mockReturnValue('/home/test/.qwen/plans'),
      activateProvisionalWorkspace: vi.fn().mockResolvedValue(undefined),
      setFileSystemService: vi.fn(),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(true),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      isWorkflowsEnabled: vi.fn().mockReturnValue(false),
      applyWorkflowsEnabledSetting: vi.fn(),
      setWorkflowKeywordTriggerEnabled: vi.fn(),
      isSafeMode: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(false),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
    };
  }

  function attachRealMcpManager(
    config: Record<string, unknown>,
    excludedMcpServers: string[],
    settingsMcpServers: Record<string, MCPServerConfig> = {},
  ) {
    const runtimeMcpServers = new Map<string, MCPServerConfig>();
    const firstPartyRuntimeMcpServers = new Set<string>();
    const promptRegistry = new PromptRegistry();
    const resourceRegistry = new ResourceRegistry();
    const sessionConfig = config as unknown as Config;
    const hasFirstPartyRuntimeMcpBinding = (name: string) => {
      const runtimeServer = runtimeMcpServers.get(name);
      return (
        isWildcardExemptFirstPartyMcpServer(name) &&
        firstPartyRuntimeMcpServers.has(name) &&
        Boolean(runtimeServer && isSdkMcpServerConfig(runtimeServer))
      );
    };
    const isFirstPartyRuntimeMcpServer = (name: string) =>
      !sessionConfig.isSafeMode() && hasFirstPartyRuntimeMcpBinding(name);
    Object.assign(config, {
      assertGeneratedUiServerNotReplaced: vi.fn(),
      getExcludedMcpServers: () => excludedMcpServers,
      getSettingsMcpServers: () => settingsMcpServers,
      getRuntimeMcpServers: () => Object.fromEntries(runtimeMcpServers),
      getMcpServers: () => ({
        ...settingsMcpServers,
        ...Object.fromEntries(runtimeMcpServers),
      }),
      getMcpServerCommand: () => undefined,
      getMcpTransportPool: () => undefined,
      getPromptRegistry: () => promptRegistry,
      getResourceRegistry: () => resourceRegistry,
      getDisabledTools: () => new Set<string>(),
      getWorkspaceContext: () => ({}),
      getDebugMode: () => false,
      isMcpServerDisabled: (name: string) =>
        isWildcardExemptFirstPartyMcpServer(name) &&
        !isFirstPartyRuntimeMcpServer(name) &&
        (runtimeMcpServers.has(name) ||
          sessionConfig.getSettingsMcpServers()?.[name])
          ? matchesAnyServerPattern(name, excludedMcpServers)
          : isMcpServerExcluded(name, excludedMcpServers),
      isMcpServerPendingApproval: () => false,
      hasFirstPartyRuntimeMcpBinding,
      isFirstPartyRuntimeMcpServer,
      addRuntimeMcpServer: (
        name: string,
        serverConfig: MCPServerConfig,
        options?: { firstParty?: boolean },
      ) => {
        runtimeMcpServers.set(name, serverConfig);
        if (
          options?.firstParty === true &&
          isSdkMcpServerConfig(serverConfig)
        ) {
          firstPartyRuntimeMcpServers.add(name);
        } else {
          firstPartyRuntimeMcpServers.delete(name);
        }
      },
      removeRuntimeMcpServer: (name: string) => {
        firstPartyRuntimeMcpServers.delete(name);
        return runtimeMcpServers.delete(name);
      },
    });
    const registry = new ToolRegistry(
      config as unknown as Config,
      undefined,
      async (serverName, message) => {
        const method = 'method' in message ? message.method : undefined;
        const result =
          method === 'initialize'
            ? {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'test', version: '1' },
              }
            : method === 'tools/list'
              ? {
                  tools: [
                    {
                      name: runtimeMcpServers.has(serverName)
                        ? 'channel_loop_list'
                        : 'settings_channel_loop',
                      description: 'List channel loops',
                      inputSchema: { type: 'object', properties: {} },
                    },
                  ],
                }
              : method === 'prompts/list'
                ? { prompts: [] }
                : method === 'resources/list'
                  ? { resources: [] }
                  : method === 'resources/templates/list'
                    ? { resourceTemplates: [] }
                    : {};
        return {
          jsonrpc: '2.0',
          id: 'id' in message ? message.id : 0,
          result,
        } as JSONRPCMessage;
      },
    );
    Object.assign(config, { getToolRegistry: () => registry });
    return {
      registry,
      manager: registry.getMcpClientManager()!,
      runtimeMcpServers,
    };
  }

  function makeSessionSettings(
    merged: Record<string, unknown> = {
      mcpServers: {},
      agents: { crossSessionMessaging: false },
    },
  ) {
    return {
      merged,
      user: { path: userSettingsPath, settings: {}, originalSettings: {} },
      reloadScopeFromDisk: vi.fn(),
      reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
      forScope: vi.fn().mockReturnValue({ settings: { mcpServers: {} } }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
  }

  async function setupSessionMocks(sessionId: string) {
    const innerConfig = makeInnerConfig();
    innerConfig.getSessionId = vi.fn().mockReturnValue(sessionId);
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      (
        createdSessionId,
        createdConfig,
        _client,
        _settings,
        _runExclusiveAutomaticHistoryMutation,
        _onActiveWorkChanged,
        workflowHistory = [],
      ) => {
        const sessionMock = {
          sessionId: createdSessionId,
          getRecoveryStatusForClient: vi.fn().mockReturnValue({
            kind: 'clean',
            canContinue: false,
          }),
          getId: vi.fn().mockReturnValue(createdSessionId),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(createdConfig),
          getWorkflowHistory: vi.fn().mockReturnValue(workflowHistory),
          refreshWorkflowHistory: vi.fn(() =>
            mockListWorkflowSnapshots(createdConfig),
          ),
          deleteWorkflowHistory: vi.fn().mockResolvedValue(false),
          noteExternalWorkflowDeletion: vi.fn(),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          beginClose: vi.fn().mockReturnValue(vi.fn()),
          beginCloseIfAvailable: vi.fn().mockReturnValue(vi.fn()),
          releaseAutomaticWorkAfterCwdRestore: vi.fn(),
          waitForCloseGateToRelease: vi.fn().mockResolvedValue(undefined),
          waitForActiveTurnsToSettle: vi.fn().mockResolvedValue(undefined),
          cancelMcpAppCalls: vi.fn(),
          cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
          cancelPromptAdmission: vi.fn(
            (controller: AbortController, reason: string) =>
              controller.abort(reason),
          ),
          enqueueBackgroundNotification: vi
            .fn()
            .mockResolvedValue({ accepted: true }),
          appendExternalRecord: vi
            .fn()
            .mockResolvedValue({ recordId: 'record-1', created: true }),
          enableLiveScreenContext: vi.fn().mockResolvedValue(undefined),
          buildAvailableCommandsSnapshot: vi.fn(() =>
            buildAvailableCommandsSnapshot(createdConfig),
          ),
          installManagedConversationActivation: vi.fn(),
          installPendingManagedConversationBinding: vi.fn(),
          commitManagedConversationBinding: vi
            .fn()
            .mockResolvedValue(undefined),
          releaseManagedConversationBinding: vi
            .fn()
            .mockResolvedValue(undefined),
          appendLiveConversationTranscript: vi
            .fn()
            .mockResolvedValue(undefined),
          collectActiveWorkHolds: vi.fn().mockReturnValue([]),
          hasStandaloneRelocationBlockers: vi.fn().mockReturnValue(false),
          recoverMessageDeletionContext: vi.fn().mockResolvedValue(undefined),
          assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
          askModRow: vi.fn().mockResolvedValue({ status: 'answered' }),
          dispose: vi.fn(),
          getSettings: vi.fn().mockReturnValue(_settings),
          enqueuePeerMessage: vi.fn().mockReturnValue(true),
          takeQueuedPeerDeliveries: vi.fn().mockReturnValue([]),
          emitGoalStatus: vi.fn(),
          renderLegacyGoalSupersession: vi.fn().mockReturnValue([]),
          captureHistorySnapshot: vi
            .fn()
            .mockReturnValue([{ role: 'user', parts: [{ text: 'before' }] }]),
          restoreHistory: vi.fn(),
          rewindToTurn: vi
            .fn()
            .mockReturnValue({ targetTurnIndex: 1, apiTruncateIndex: 2 }),
          beginHistoryMutation: vi.fn().mockImplementation(() => vi.fn()),
          getRewindCutPoint: vi.fn().mockReturnValue(0),
          getRewindDaemonPromptId: vi.fn(),
          clearActiveTodoPlanRevision: vi.fn(),
          clearTodoStopGuardTrust: vi.fn(),
          getDefaultReasoningConfig: vi.fn(() =>
            getDefaultReasoningConfig(createdConfig, _settings),
          ),
          reloadReasoningSelection: vi.fn(),
          persistReasoningSelection: vi.fn(),
          setSessionReasoningSelection: vi.fn(),
          getSessionReasoningSelection: vi.fn(),
          hardSuspendTodoStopGuard: vi.fn(),
          sendMidTurnInputNow: vi.fn(),
          releaseTodoStopGuardQueuedPromptWait: vi.fn().mockReturnValue(true),
          isIdle: vi.fn().mockReturnValue(true),
          isTurnIdle: vi.fn().mockReturnValue(true),
          getCreatedAt: vi.fn().mockReturnValue(1_700_000_000_000),
          getTurnCount: vi.fn().mockReturnValue(3),
          prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
        };
        return sessionMock as unknown as InstanceType<typeof Session>;
      },
    );
    return innerConfig;
  }

  async function bootInitializedAcpAgent(
    settings: LoadedSettings,
    privateParentCapability?: string,
    mcpAppHost = false,
  ) {
    const agentPromise = privateParentCapability
      ? runAcpAgent(mockConfig, settings, mockArgv, {
          privateParentCapability,
        })
      : runAcpAgent(mockConfig, settings, mockArgv);
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: mcpAppHost
        ? { _meta: { 'qwen.mcpAppHost': true } }
        : {},
      ...(privateParentCapability
        ? {
            _meta: {
              'qwen-code/private-parent-capability': privateParentCapability,
            },
          }
        : {}),
    });
    return { agent, agentPromise };
  }

  it('rejects a spoofed first-party channel_loop add from an untrusted ACP parent', async () => {
    const sessionId = 'session-untrusted-channel-loop';
    const innerConfig = await setupSessionMocks(sessionId);
    const { manager, runtimeMcpServers } = attachRealMcpManager(
      innerConfig as unknown as Record<string, unknown>,
      ['*'],
    );
    const settings = makeSessionSettings({ mcp: { excluded: ['*'] } });
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await bootInitializedAcpAgent(settings);

    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      expect(
        (innerConfig as unknown as Config).isMcpServerDisabled('channel_loop'),
      ).toBe(false);
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
          sessionId,
          name: 'channel_loop',
          originatorClientId: 'channel',
          firstParty: true,
          config: { type: 'sdk', __clientMcpOverWs: true },
        }),
      ).rejects.toMatchObject({
        code: -32099,
        data: {
          errorKind: 'invalid_config',
          serverName: 'channel_loop',
          reason: expect.stringContaining('excludedMcpServers'),
        },
      });
      expect(manager.getMcpClientAccounting().total).toBe(0);
      expect(runtimeMcpServers.has('channel_loop')).toBe(false);
    } finally {
      mockConnectionState.resolve();
      await manager.stop();
      await agentPromise;
    }
  });

  it('rejects a spoofed first-party channel_loop remove from an untrusted ACP parent', async () => {
    const sessionId = 'session-untrusted-channel-loop';
    const innerConfig = await setupSessionMocks(sessionId);
    const { manager, runtimeMcpServers } = attachRealMcpManager(
      innerConfig as unknown as Record<string, unknown>,
      ['*'],
    );
    const settings = makeSessionSettings({ mcp: { excluded: ['*'] } });
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await bootInitializedAcpAgent(settings);

    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const sdkServer = { type: 'sdk' as const, __clientMcpOverWs: true };
      await manager.addRuntimeMcpServer('channel_loop', sdkServer, 'channel', {
        firstParty: true,
      });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove, {
          sessionId,
          name: 'channel_loop',
          originatorClientId: 'attacker',
          firstParty: true,
        }),
      ).resolves.toMatchObject({ skipped: true, reason: 'not_present' });
      expect(runtimeMcpServers.has('channel_loop')).toBe(true);
      expect(manager.getMcpClientAccounting().total).toBe(1);
    } finally {
      mockConnectionState.resolve();
      await manager.stop();
      await agentPromise;
    }
  });

  it.each([
    { wildcard: false, firstParty: true, workspace: false },
    { wildcard: true, firstParty: true, workspace: false },
    { wildcard: false, firstParty: false, workspace: false },
    { wildcard: false, firstParty: false, workspace: true },
  ])(
    'restores the settings channel_loop (wildcard=$wildcard, firstParty=$firstParty, workspace=$workspace)',
    async ({ wildcard, firstParty, workspace }) => {
      const sessionId = 'session-shadowed-channel-loop';
      const name = 'channel_loop';
      const excluded = wildcard ? ['*'] : [];
      const settingsMcpServers = { [name]: { type: 'sdk' as const } };
      const innerConfig = await setupSessionMocks(sessionId);
      const { setTools } = innerConfig.getLlmClient();
      const config = innerConfig as unknown as Config;
      const { manager, registry } = attachRealMcpManager(
        innerConfig as unknown as Record<string, unknown>,
        excluded,
        settingsMcpServers,
      );
      const workspaceManager = {
        removeRuntimeMcpServer: vi.fn().mockResolvedValue({
          name,
          removed: true,
          wasShadowingSettings: true,
        }),
        discoverMcpToolsForServer: vi.fn(),
      };
      if (workspace) {
        Object.assign(mockConfig, {
          getToolRegistry: () => ({
            getMcpClientManager: () => workspaceManager,
          }),
        });
      }
      const settings = makeSessionSettings({
        mcp: { excluded },
        mcpServers: settingsMcpServers,
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        settings,
        'test-private-parent',
      );

      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        await manager.discoverMcpToolsForServer(name, config);
        expect(
          registry.getToolsByServer(name).map((tool) => tool.name),
        ).toEqual(wildcard ? [] : ['mcp__channel_loop__settings_channel_loop']);

        const request = {
          sessionId,
          name,
          originatorClientId: 'channel',
          firstParty,
        };
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
            ...request,
            config: { type: 'sdk', __clientMcpOverWs: true },
          }),
        ).resolves.toMatchObject({
          shadowedSettings: true,
          ...(firstParty ? { shadowedLiveSettings: !wildcard } : {}),
        });
        expect(
          registry.getToolsByServer(name).map((tool) => tool.name),
        ).toEqual(['mcp__channel_loop__channel_loop_list']);

        setTools.mockClear();
        await expect(
          agent.extMethod(
            workspace
              ? SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove
              : SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
            request,
          ),
        ).resolves.toMatchObject({
          removed: true,
          wasShadowingSettings: true,
        });
        expect(setTools).toHaveBeenCalledOnce();
        expect(manager.getMcpClientAccounting().total).toBe(wildcard ? 0 : 1);
        expect(
          registry.getToolsByServer(name).map((tool) => tool.name),
        ).toEqual(wildcard ? [] : ['mcp__channel_loop__settings_channel_loop']);
        if (workspace) {
          expect(
            workspaceManager.removeRuntimeMcpServer,
          ).toHaveBeenCalledExactlyOnceWith(name, 'channel');
          expect(
            workspaceManager.discoverMcpToolsForServer,
          ).toHaveBeenCalledExactlyOnceWith(name, mockConfig);
        }
      } finally {
        mockConnectionState.resolve();
        await manager.stop();
        await agentPromise;
      }
    },
  );

  it('finishes workspace runtime removal before waiting on a hung settings restore', async () => {
    const sessionId = 'session-hung-mcp-restore';
    const name = 'channel_loop';
    const removed = { name, removed: true, wasShadowingSettings: true };
    const innerConfig = await setupSessionMocks(sessionId);
    let completeSessionRemoval!: (result: typeof removed) => void;
    const sessionRemoval = new Promise<typeof removed>((resolve) => {
      completeSessionRemoval = resolve;
    });
    const sessionManager = {
      removeRuntimeMcpServer: vi.fn().mockReturnValue(sessionRemoval),
      discoverMcpToolsForServer: vi.fn(),
    };
    const workspaceManager = {
      removeRuntimeMcpServer: vi.fn().mockResolvedValue(removed),
      discoverMcpToolsForServer: vi.fn(() => new Promise<void>(() => {})),
    };
    Object.assign(innerConfig, {
      getToolRegistry: () => ({ getMcpClientManager: () => sessionManager }),
    });
    Object.assign(mockConfig, {
      getToolRegistry: () => ({ getMcpClientManager: () => workspaceManager }),
    });
    const settings = makeSessionSettings();
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await bootInitializedAcpAgent(settings);

    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      vi.useFakeTimers();
      const onRemoved = vi.fn();
      const result = agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
        { name, originatorClientId: 'channel' },
      );
      void result.then(onRemoved);

      await vi.advanceTimersByTimeAsync(0);
      expect(
        workspaceManager.removeRuntimeMcpServer,
      ).toHaveBeenCalledExactlyOnceWith(name, 'channel');
      expect(
        sessionManager.removeRuntimeMcpServer,
      ).toHaveBeenCalledExactlyOnceWith(name, 'channel');
      expect(workspaceManager.discoverMcpToolsForServer).not.toHaveBeenCalled();
      expect(sessionManager.discoverMcpToolsForServer).not.toHaveBeenCalled();

      completeSessionRemoval(removed);
      await vi.advanceTimersByTimeAsync(0);
      expect(
        workspaceManager.discoverMcpToolsForServer,
      ).toHaveBeenCalledExactlyOnceWith(name, mockConfig);
      expect(
        sessionManager.discoverMcpToolsForServer,
      ).toHaveBeenCalledExactlyOnceWith(name, innerConfig);
      expect(onRemoved).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(onRemoved).toHaveBeenCalledExactlyOnceWith(removed);
      await expect(result).resolves.toMatchObject(removed);
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        "Settings MCP server 'channel_loop' restore still running after 5000ms in workspace",
      );
    } finally {
      vi.useRealTimers();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
