/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, vi, beforeEach, afterEach } from 'vitest';

import type { EventEmitter } from 'node:events';
import { Session, type DaemonToolLoopState } from '../Session.js';

import type {
  Content,
  FunctionCall,
  GenerateContentResponse,
  Part,
} from '@google/genai';
import type {
  ChatRecord,
  Config,
  Extension,
  LlmChat,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode, AuthType } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import { SettingScope } from '../../../config/settings.js';
import * as settingsModule from '../../../config/settings.js';
import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';

import type { LoadedSettings } from '../../../config/settings.js';
import * as nonInteractiveCliCommands from '../../../nonInteractiveCliCommands.js';

const debugLoggerWarnSpy = vi.hoisted(() => vi.fn());
const readActualSettingsSnapshot = settingsModule.readSettingsSnapshot;
const debugLoggerDebugSpy = vi.hoisted(() => vi.fn());
const runVisionBridgeSpy = vi.hoisted(() => vi.fn());
const bridgeToolResultImagesSpy = vi.hoisted(() => vi.fn());
const refreshMemoryAfterManagedWriteSpy = vi.hoisted(() => vi.fn());
const refreshMemoryInstructionSpy = vi.hoisted(() => vi.fn());
const transcribeVoiceAudioSpy = vi.hoisted(() => vi.fn());
const startToolSpanSpy = vi.hoisted(() => vi.fn());
const endToolSpanSpy = vi.hoisted(() => vi.fn());
const addToolArgumentsAttributesSpy = vi.hoisted(() => vi.fn());
const addToolCallResultAttributesSpy = vi.hoisted(() => vi.fn());
const logLoopDetectedSpy = vi.hoisted(() => vi.fn());
const deleteWorkflowSnapshotSpy = vi.hoisted(() => vi.fn());
const listWorkflowSnapshotsSpy = vi.hoisted(() => vi.fn());
const agentTelemetry = vi.hoisted(() => ({
  span: {},
  getActiveInteractionSpan: vi.fn(),
  addAgentInputMessageAttributes: vi.fn(),
  captures: [] as Array<{
    beginResponse: ReturnType<typeof vi.fn>;
    appendText: ReturnType<typeof vi.fn>;
    observeFinishReason: ReturnType<typeof vi.fn>;
    restartAttempt: ReturnType<typeof vi.fn>;
    commitResponse: ReturnType<typeof vi.fn>;
    writeToSpan: ReturnType<typeof vi.fn>;
  }>,
}));
const TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD =
  'craft/claimTodoStopGuardContinuation';
// Records every LoopTickResolver construction's deps so a test can assert what
// Session computed (e.g. the home confinement root) without a private-field peek.
const loopTickResolverDepsSpy = vi.hoisted(() => vi.fn());
const structuredErrorCauses = vi.hoisted(() => new WeakMap<object, unknown>());
const runAcpToolBatchSpy = vi.hoisted(() => vi.fn());
const actualToolBatch = vi.hoisted(
  () =>
    ({}) as {
      run?: typeof import('../acp-tool-batch.js').runAcpToolBatch;
    },
);

// Each case runs the real tool batch unless it scripts the spy.
vi.mock('../acp-tool-batch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../acp-tool-batch.js')>();
  actualToolBatch.run = actual.runAcpToolBatch;
  return {
    ...actual,
    runAcpToolBatch: (...args: unknown[]) => runAcpToolBatchSpy(...args),
  };
});

// The shared loop runs as it is; the spy sees each `runAgentLoop` call.
vi.mock(
  '@qwen-code/qwen-code-core/core/agent-loop.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/core/agent-loop.js')
      >();
    return { ...actual, runAgentLoop: vi.fn(actual.runAgentLoop) };
  },
);

// Session imports getStructuredErrorCause from the turn module, not the barrel.
vi.mock('@qwen-code/qwen-code-core/core/turn.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/core/turn.js')
    >();
  return {
    ...actual,
    getStructuredErrorCause: (error: core.StructuredError) =>
      structuredErrorCauses.get(error) ?? actual.getStructuredErrorCause(error),
  };
});

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => ({
      debug: debugLoggerDebugSpy,
      info: vi.fn(),
      warn: debugLoggerWarnSpy,
      error: vi.fn(),
    }),
    generatePromptSuggestion: vi.fn(),
    logPromptSuggestion: vi.fn(),
    runVisionBridge: runVisionBridgeSpy,
    bridgeToolResultImages: bridgeToolResultImagesSpy,
    refreshMemoryAfterManagedWrite: refreshMemoryAfterManagedWriteSpy,
    refreshMemoryInstruction: refreshMemoryInstructionSpy,
    getActiveInteractionSpan: agentTelemetry.getActiveInteractionSpan,
    addAgentInputMessageAttributes:
      agentTelemetry.addAgentInputMessageAttributes,
    AgentOutputMessageCapture: class {
      beginResponse = vi.fn();
      appendText = vi.fn();
      observeFinishReason = vi.fn();
      restartAttempt = vi.fn();
      commitResponse = vi.fn();
      writeToSpan = vi.fn();

      constructor(_config?: unknown) {
        agentTelemetry.captures.push(this);
      }
    },
    startToolSpan: (...args: Parameters<typeof actual.startToolSpan>) => {
      startToolSpanSpy(...args);
      return actual.startToolSpan(...args);
    },
    endToolSpan: (...args: Parameters<typeof actual.endToolSpan>) => {
      endToolSpanSpy(...args);
      return actual.endToolSpan(...args);
    },
    addToolArgumentsAttributes: (
      ...args: Parameters<typeof actual.addToolArgumentsAttributes>
    ) => {
      addToolArgumentsAttributesSpy(...args);
      return actual.addToolArgumentsAttributes(...args);
    },
    addToolCallResultAttributes: (
      ...args: Parameters<typeof actual.addToolCallResultAttributes>
    ) => {
      addToolCallResultAttributesSpy(...args);
      return actual.addToolCallResultAttributes(...args);
    },
    logLoopDetected: (...args: Parameters<typeof actual.logLoopDetected>) => {
      logLoopDetectedSpy(...args);
      return actual.logLoopDetected(...args);
    },
    deleteWorkflowSnapshot: deleteWorkflowSnapshotSpy,
    listWorkflowSnapshots: listWorkflowSnapshotsSpy,
    // Transparent recording wrapper: records the constructor deps, then behaves
    // exactly like the real resolver (subclass → instanceof + methods preserved).
    LoopTickResolver: class extends actual.LoopTickResolver {
      constructor(
        ...args: ConstructorParameters<typeof actual.LoopTickResolver>
      ) {
        loopTickResolverDepsSpy(args[0]);
        super(...args);
      }
    },
  };
});

vi.mock('../../../nonInteractiveCliCommands.js', () => ({
  ALLOWED_BUILTIN_COMMANDS_NON_INTERACTIVE: [
    'init',
    'summary',
    'compress',
    'bug',
  ],
  getAvailableCommands: vi.fn(),
  handleSlashCommand: vi.fn(),
}));

vi.mock(
  '@qwen-code/serve/support/services/voice-transcriber.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/serve/support/services/voice-transcriber.js')
      >();
    return {
      ...actual,
      transcribeVoiceAudio: transcribeVoiceAudioSpy,
    };
  },
);

function chatRecord(overrides: Record<string, unknown>): ChatRecord {
  return {
    uuid: 'record',
    parentUuid: null,
    sessionId: 'test-session-id',
    timestamp: '2026-05-17T07:27:15.251Z',
    type: 'user',
    cwd: process.cwd(),
    version: '0.15.11',
    ...overrides,
  } as ChatRecord;
}

// Helper to create empty async generator (avoids memory leak from inline generators)
function createEmptyStream() {
  return (async function* () {})();
}

/**
 * Points os.homedir() at `home` for a test by overriding the env vars libuv
 * reads — the module export itself can't be spied under ESM. Returns a restore
 * function.
 */
function setFakeHome(home: string): () => void {
  const keys = [
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'HOMESHARE',
  ] as const;
  const prev = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  ) as Record<(typeof keys)[number], string | undefined>;
  for (const key of keys) {
    process.env[key] = home;
  }
  return () => {
    for (const key of keys) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  };
}

// Helper to create async generator with chunks (avoids memory leak).
// COMPRESSED events carry `info` instead of `value`.
function createStreamWithChunks(
  chunks: Array<{ type: unknown; value?: unknown; info?: unknown }>,
) {
  return (async function* () {
    for (const chunk of chunks) {
      yield chunk;
    }
  })();
}

/**
 * Builds a sendMessageStream mock for the #9529 session-token-limit tests:
 * the first send streams usage metadata over the 100-token limit those tests
 * configure (so the count lands in the session's route-scoped cache), and
 * the second send returns an empty stream.
 */
function createOverLimitUsageSendStream() {
  return vi
    .fn()
    .mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            usageMetadata: {
              totalTokenCount: 101,
              promptTokenCount: 101,
            },
          },
        },
      ]),
    )
    .mockResolvedValueOnce(createEmptyStream());
}

/**
 * Installs the shared vision-override mock surface for the #9529
 * override-route tests: the 100-token session limit, the vision/primary
 * route identity discriminator, the modality and vision-bridge selectors,
 * and a base LLM client whose `resolveForModel` resolves to the vision
 * agent. Returns the `resolveForModel` mock so a test can swap in a
 * rejecting one (the fail-closed path) or assert on its calls.
 */
function setupVisionRouteOverrideMocks(
  mockConfig: Config,
  resolveForModel?: ReturnType<typeof vi.fn>,
): ReturnType<typeof vi.fn> {
  const resolver =
    resolveForModel ??
    vi.fn().mockResolvedValue({
      contentGenerator: {},
      contentGeneratorConfig: { model: 'vision-agent' },
      model: 'vision-agent',
    });
  mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
  mockConfig.getModelRouteIdentity = vi.fn((model?: string) =>
    model === 'vision-agent' ? 'route-vision' : 'route-primary',
  );
  mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
  mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
    id: 'vision-agent',
    baseUrl: 'https://vision.example.com/v1',
    agentCapable: true,
  });
  mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
    resolveForModel: resolver,
  });
  return resolver;
}

/** Builds provider preparation metadata that arrives before complete arguments. */
function createPreparationResponse(
  callId: string,
  toolName: string,
): GenerateContentResponse {
  const response = {} as GenerateContentResponse;
  core.setToolCallPreparations(response, [{ callId, toolName }]);
  return response;
}

/**
 * A response that yields `chunks`, reports it is still streaming, then stays
 * open until `release` resolves or `signal` aborts — ending like LlmChat does
 * on an abort, by throwing the abort reason.
 */
function createOpenStream(
  chunks: Array<{ type: unknown; value?: unknown }>,
  signal: AbortSignal,
  release: Promise<void>,
  onStreaming: () => void,
) {
  return (async function* () {
    yield* chunks;
    onStreaming();
    await Promise.race([
      release,
      new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      ),
    ]);
    signal.throwIfAborted();
  })();
}

function createFailingStream(message: string, beforeThrow?: () => void) {
  return (async function* () {
    beforeThrow?.();
    yield* [];
    throw new Error(message);
  })();
}

function expectCompressBeforeSend(
  compressMock: ReturnType<typeof vi.fn>,
  sendMock: ReturnType<typeof vi.fn>,
  callIndex: number,
) {
  expect(compressMock.mock.invocationCallOrder.length).toBeGreaterThan(
    callIndex,
  );
  expect(sendMock.mock.invocationCallOrder.length).toBeGreaterThan(callIndex);
  expect(compressMock.mock.invocationCallOrder[callIndex]).toBeLessThan(
    sendMock.mock.invocationCallOrder[callIndex],
  );
}

let mockChat: LlmChat;
let mockConfig: Config;
type SessionTestClient = AgentSideConnection & {
  requestPermission(params: RequestPermissionRequest): Promise<
    RequestPermissionResponse & {
      answers?: Record<string, string>;
    }
  >;
  sessionUpdate(
    params: SessionNotification & {
      update: {
        _meta?: {
          availableSkills?: string[];
          availableSkillDetails?: Array<{ name: string }>;
          backgroundTask?: {
            kind?: string;
            status?: string;
            taskId?: string;
            turnId?: string;
            turnComplete?: boolean;
          };
          backgroundTurn?: { kind: string; label?: string };
          goalState?: { activity: string };
          source?: string;
          provenance?: string;
          subagentProgress?: boolean;
          toolLifecycle?: unknown;
        };
      };
    },
  ): Promise<void>;
};
let mockClient: SessionTestClient;
let mockSettings: LoadedSettings;
let session: Session;
let currentModel: string;
let currentAuthType: AuthType;
let goalProposalTurnKey: string | undefined;
let originalServeStamp: string | undefined;
let switchModelSpy: ReturnType<typeof vi.fn>;
let getAvailableCommandsSpy: ReturnType<typeof vi.fn>;
let approvalModeChangeListener:
  | ((mode: ApprovalMode, prePlanMode: ApprovalMode | undefined) => void)
  | undefined;
let unsubscribeApprovalModeChange: ReturnType<typeof vi.fn>;
let mockChatRecordingService: {
  supportsMessageGroupDeletion: ReturnType<typeof vi.fn>;
  deleteMessageGroups: ReturnType<typeof vi.fn>;
  readActiveTranscriptChain: ReturnType<typeof vi.fn>;
  recordTurnAttempt: ReturnType<typeof vi.fn>;
  recordTurnResult: ReturnType<typeof vi.fn>;
  recordUserMessage: ReturnType<typeof vi.fn>;
  recordTurnStarted: ReturnType<typeof vi.fn>;
  recordCronPrompt: ReturnType<typeof vi.fn>;
  recordGoalRuntimeMessage: ReturnType<typeof vi.fn>;
  recordGoalTurnEnd: ReturnType<typeof vi.fn>;
  recordMidTurnUserMessage: ReturnType<typeof vi.fn>;
  recordUiTelemetryEvent: ReturnType<typeof vi.fn>;
  recordToolResult: ReturnType<typeof vi.fn>;
  recordSlashCommand: ReturnType<typeof vi.fn>;
  recordBackgroundTaskCompleted: ReturnType<typeof vi.fn>;
  recordBackgroundNotificationDelivery: ReturnType<typeof vi.fn>;
  recordNotification: ReturnType<typeof vi.fn>;
  recordNotificationStrict: ReturnType<typeof vi.fn>;
  recordExternalAgentRecordStrict: ReturnType<typeof vi.fn>;
  findExternalAgentRecord: ReturnType<typeof vi.fn>;
  recordRealtimeConversation: ReturnType<typeof vi.fn>;
  recordFileHistorySnapshot: ReturnType<typeof vi.fn>;
  getRewindTurnIndex: ReturnType<typeof vi.fn>;
  getRewindDaemonPromptId: ReturnType<typeof vi.fn>;
  rewindRecording: ReturnType<typeof vi.fn>;
  setSummaryCountChangedCallback: ReturnType<typeof vi.fn>;
  setTitleRecordedCallback: ReturnType<typeof vi.fn>;
  setLastUserPromptRecordedCallback: ReturnType<typeof vi.fn>;
  getBranchCheckpointCursor: ReturnType<typeof vi.fn>;
  recordBranchCheckpointTransaction: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
  recordSessionModel: ReturnType<typeof vi.fn>;
  recordSessionApprovalMode: ReturnType<typeof vi.fn>;
  recordAttributionSnapshot: ReturnType<typeof vi.fn>;
};
let mockFileHistoryService: {
  makeSnapshot: ReturnType<typeof vi.fn>;
  getSnapshots: ReturnType<typeof vi.fn>;
  restoreFromSnapshots: ReturnType<typeof vi.fn>;
  rewind: ReturnType<typeof vi.fn>;
};
let currentLlmClient: core.LlmClient | undefined;
let mockLlmClient: {
  getChat: ReturnType<typeof vi.fn>;
  getHistoryTail: ReturnType<typeof vi.fn>;
  getHistoryToolCallFingerprints: ReturnType<typeof vi.fn>;
  getTrustedUserAnswers: ReturnType<typeof vi.fn>;
  recordTrustedUserAnswers: ReturnType<typeof vi.fn>;
  setHistory: ReturnType<typeof vi.fn>;
  stripOrphanedUserEntriesFromHistory: ReturnType<typeof vi.fn>;
  truncateHistory: ReturnType<typeof vi.fn>;
  isInitialized: ReturnType<typeof vi.fn>;
  refreshStartupContextReminder: ReturnType<typeof vi.fn>;
  refreshSystemInstruction: ReturnType<typeof vi.fn>;
  setTools: ReturnType<typeof vi.fn>;
  tryCompressChat: ReturnType<typeof vi.fn>;
  activatePreparedMemoryRecallTransition: ReturnType<typeof vi.fn>;
  beginManagedAutoMemoryRecall: ReturnType<typeof vi.fn>;
  consumeManagedAutoMemoryRecall: ReturnType<typeof vi.fn>;
  commitManagedAutoMemoryRecallDelivery: ReturnType<typeof vi.fn>;
  discardManagedAutoMemoryRecallDelivery: ReturnType<typeof vi.fn>;
  finishManagedAutoMemoryRecall: ReturnType<typeof vi.fn>;
  runManagedAutoMemoryBackgroundTasks: ReturnType<typeof vi.fn>;
  consumePendingMemoryTaskPromises: ReturnType<typeof vi.fn>;
  captureCacheSafeParams: ReturnType<typeof vi.fn>;
  recordCompletedToolCall: ReturnType<typeof vi.fn>;
  resetManagedAutoMemoryAfterCompression: ReturnType<typeof vi.fn>;
  admitUserPrompt: ReturnType<typeof vi.fn>;
  sendMessageStream: ReturnType<typeof vi.fn>;
};
let mockMemoryManager: {
  scheduleMetadataMigration: ReturnType<typeof vi.fn>;
  scheduleExtract: ReturnType<typeof vi.fn>;
  scheduleDream: ReturnType<typeof vi.fn>;
  resetExhaustedBodyRefsForCurrentTurn: ReturnType<typeof vi.fn>;
  markAllMemoryBodiesEvictedFromHistory: ReturnType<typeof vi.fn>;
  reconcileMemoryBodiesPresentInHistory: ReturnType<typeof vi.fn>;
  restoreMemoryBodiesPresentInHistory: ReturnType<typeof vi.fn>;
};
let mockBackgroundTaskRegistry: {
  abortAll: ReturnType<typeof vi.fn>;
  setNotificationCallback: ReturnType<typeof vi.fn>;
  setStatusChangeCallback: ReturnType<typeof vi.fn>;
  clearStatusChangeCallback: ReturnType<typeof vi.fn>;
  hasUnfinalizedTasks: ReturnType<typeof vi.fn>;
  hasRunningTasks: ReturnType<typeof vi.fn>;
  listUnfinalizedBackgroundAgentIds: ReturnType<typeof vi.fn>;
  getAll: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
};
let mockMonitorRegistry: {
  setStatusChangeCallback: ReturnType<typeof vi.fn>;
  clearStatusChangeCallback: ReturnType<typeof vi.fn>;
  setNotificationCallback: ReturnType<typeof vi.fn>;
  getAll: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
};
let mockBackgroundShellRegistry: {
  setNotificationCallback: ReturnType<typeof vi.fn>;
  setStatusChangeCallback: ReturnType<typeof vi.fn>;
  clearStatusChangeCallback: ReturnType<typeof vi.fn>;
  hasRunningEntries: ReturnType<typeof vi.fn>;
  getAll: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
};
let mockToolRegistry: {
  getAllToolNames: ReturnType<typeof vi.fn>;
  getTool: ReturnType<typeof vi.fn>;
  ensureTool: ReturnType<typeof vi.fn>;
  isDeferredAndHidden: ReturnType<typeof vi.fn>;
  registerTool: ReturnType<typeof vi.fn>;
  unregisterTool: ReturnType<typeof vi.fn>;
  registerPermissionDeferredFactory: ReturnType<typeof vi.fn>;
  revealDeferredTool: ReturnType<typeof vi.fn>;
  unrevealDeferredTool: ReturnType<typeof vi.fn>;
  warmAll: ReturnType<typeof vi.fn>;
  getFunctionDeclarationsFiltered: ReturnType<typeof vi.fn>;
  getPermissionAliases?: ReturnType<typeof vi.fn>;
  getMcpToolIdentity?: ReturnType<typeof vi.fn>;
  // Unset by default so the bridge gate stays off; tests that exercise it
  // assign a review lookup.
  getReviewedDeclaration?: ReturnType<typeof vi.fn>;
};
let mockWorkflowRunRegistry: {
  hasRunningEntries: ReturnType<typeof vi.fn>;
  setCompletionCallback: ReturnType<typeof vi.fn>;
  setStatusChangeCallback: ReturnType<typeof vi.fn>;
  setSnapshotPersistedCallback: ReturnType<typeof vi.fn>;
  clearStatusChangeCallback: ReturnType<typeof vi.fn>;
  setApprovalRequestCallback: ReturnType<typeof vi.fn>;
  resolvePendingApproval: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  getHandle: ReturnType<typeof vi.fn>;
  isStarting: ReturnType<typeof vi.fn>;
  listStartingRunIds: ReturnType<typeof vi.fn>;
  removeTerminal: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  abortAll: ReturnType<typeof vi.fn>;
};
let mockGoalRuntime: {
  getSnapshot: ReturnType<typeof vi.fn>;
  getRecoveryCause: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  beginTurn: ReturnType<typeof vi.fn>;
  releaseTurn: ReturnType<typeof vi.fn>;
  markTurnDelivered: ReturnType<typeof vi.fn>;
  permitForTurn: ReturnType<typeof vi.fn>;
  getVerifierFeedback: ReturnType<typeof vi.fn>;
  finishTurn: ReturnType<typeof vi.fn>;
  dispatch: ReturnType<typeof vi.fn>;
};
let boundGoalHost: core.GoalTurnHost | undefined;

export type ToolCallInternals = {
  runToolCalls: (
    abortSignal: AbortSignal,
    promptId: string,
    functionCalls: FunctionCall[],
    toolLoopState?: DaemonToolLoopState,
    onFullTurnModel?: (model: string) => boolean,
  ) => Promise<{
    parts: Part[];
    stopAfterPermissionCancel: boolean;
    loopDetected?: boolean;
  }>;
};

export function mockAllowedTool(
  name: string,
  execute: ReturnType<typeof vi.fn>,
) {
  return {
    name,
    kind: core.Kind.Read,
    displayName: name,
    description: name,
    build: vi.fn().mockReturnValue({
      params: {},
      execute,
      getDefaultPermission: vi.fn().mockResolvedValue('allow'),
      getDescription: vi.fn().mockReturnValue(name),
      toolLocations: vi.fn().mockReturnValue([]),
    }),
    canUpdateOutput: false,
    isOutputMarkdown: true,
  };
}

export function emitNestedInfoPermission(
  eventEmitter: EventEmitter,
  respond: ReturnType<typeof vi.fn>,
) {
  eventEmitter.emit(core.AgentEventType.TOOL_WAITING_APPROVAL, {
    subagentId: 'subagent-1',
    round: 1,
    callId: 'nested_shell',
    name: core.ToolNames.SHELL,
    description: 'Shell permission',
    args: {},
    confirmationDetails: {
      type: 'info',
      title: 'Shell permission',
      prompt: 'Allow shell?',
    },
    respond,
    timestamp: Date.now(),
  });
}

function mockConfirmingTool(
  name: string,
  execute: ReturnType<typeof vi.fn>,
  type: core.ToolCallConfirmationDetails['type'] = 'ask_user_question',
  onConfirm: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(undefined),
) {
  return {
    name,
    kind: core.Kind.Other,
    displayName: name,
    description: name,
    build: vi.fn().mockReturnValue({
      params: {},
      execute,
      getDefaultPermission: vi.fn().mockResolvedValue('ask'),
      getConfirmationDetails: vi.fn().mockResolvedValue({
        type,
        title: name,
        questions:
          type === 'ask_user_question'
            ? [{ header: 'Continue?', question: 'Continue?' }]
            : undefined,
        onConfirm,
      }),
      getDescription: vi.fn().mockReturnValue(name),
      toolLocations: vi.fn().mockReturnValue([]),
    }),
    canUpdateOutput: false,
    isOutputMarkdown: true,
  };
}

function makeExtension(overrides: Partial<Extension> = {}): Extension {
  return {
    id: 'browser',
    name: 'browser',
    displayName: 'Browser',
    version: '1.0.0',
    isActive: true,
    path: process.cwd(),
    config: {
      name: 'browser',
      version: '1.0.0',
      description: 'Browser automation',
    },
    mcpServers: {
      'browser-mcp': {
        command: 'node',
      },
    },
    contextFiles: [],
    skills: [
      {
        name: 'browser-skill',
        description: 'Use browser tools',
        path: 'skills/browser/SKILL.md',
      },
    ],
    ...overrides,
  } as Extension;
}

/**
 * The first message sent to the model, without the date reminder the
 * LlmClient adds because the mocked history has no startup context.
 */
function firstSentMessage(): Part[] {
  const call = vi.mocked(mockChat.sendMessageStream).mock.calls[0];
  const request = call?.[1] as { message?: Part[] } | undefined;
  return (request?.message ?? []).filter(
    (part) => part.partMetadata?.[core.DATE_REMINDER_METADATA] === undefined,
  );
}

/** Reads a request's text as the chat does: a bare string is a text part. */
function textParts(parts: ReadonlyArray<Part | string>): string[] {
  return parts.flatMap((part) =>
    typeof part === 'string'
      ? [part]
      : typeof part.text === 'string'
        ? [part.text]
        : [],
  );
}

function stopHookNotices() {
  return vi
    .mocked(mockClient.sessionUpdate)
    .mock.calls.flatMap(([{ update }]) =>
      update._meta?.['source'] === 'stop_hook_notice'
        ? [update._meta['stopReason']]
        : [],
    );
}

function agentMessageChunks(): string[] {
  return vi
    .mocked(mockClient.sessionUpdate)
    .mock.calls.flatMap(([params]) =>
      params.update.sessionUpdate === 'agent_message_chunk' &&
      params.update.content.type === 'text'
        ? [params.update.content.text]
        : [],
    );
}

const makeWorkflowApproval = (approvalId: string): core.WorkflowApproval => ({
  approvalId,
  subagentId: `agent-${approvalId}`,
  callId: `call-${approvalId}`,
  name: 'run_shell_command',
  description: 'Run command',
  confirmationDetails: {
    type: 'exec',
    title: 'Run command',
    command: 'echo safe',
    rootCommand: 'echo',
    hideAlwaysAllow: true,
  },
  at: 1,
});

const channelWorkflowOrigin = {
  channelName: 'telegram',
  chatId: 'launch-chat',
  threadId: 'launch-thread',
  senderId: 'launch-user',
  userInitiated: true as const,
};

// Runs a full exit_plan_mode approval turn and returns the permission
// request the client received, so tests can assert the observable
// `_meta.qwenTodoApproval` binding instead of poking the private
// `activeTodoPlanRevision` field. Mirrors the it.each harness in the
// prompt describe block.
async function runExitPlanModeApprovalPrompt(
  onConfirm = vi.fn().mockResolvedValue(undefined),
): Promise<Parameters<AgentSideConnection['requestPermission']>[0]> {
  let mode = ApprovalMode.PLAN;
  const hookSpy = vi
    .spyOn(core, 'firePermissionRequestHook')
    .mockResolvedValue({
      hasDecision: true,
      shouldAllow: true,
      updatedInput: { plan: 'Hook-replaced plan' },
      denyMessage: undefined,
    });
  const invocation = {
    params: { plan: 'Original plan' },
    requiresUserInteraction: vi.fn().mockReturnValue(true),
    getDefaultPermission: vi.fn().mockResolvedValue('ask'),
    getConfirmationDetails: vi.fn().mockResolvedValue({
      type: 'plan',
      title: 'Approve plan',
      plan: 'Original plan',
      hideAlwaysAllow: true,
      onConfirm,
    }),
    getDescription: vi.fn().mockReturnValue('Plan:'),
    toolLocations: vi.fn().mockReturnValue([]),
    execute: vi.fn().mockImplementation(async () => {
      mode = ApprovalMode.DEFAULT;
      return { llmContent: 'approved', returnDisplay: 'approved' };
    }),
  };
  const tool = {
    name: core.ToolNames.EXIT_PLAN_MODE,
    kind: core.Kind.Think,
    build: vi.fn().mockReturnValue(invocation),
  };

  mockToolRegistry.getTool.mockReturnValue(tool);
  mockConfig.getApprovalMode = vi.fn(() => mode);
  mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
  mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
  mockConfig.getMessageBus = vi.fn().mockReturnValue({});
  mockChat.sendMessageStream = vi.fn().mockResolvedValue(
    createStreamWithChunks([
      {
        type: core.StreamEventType.CHUNK,
        value: {
          functionCalls: [
            {
              id: 'call-exit-plan',
              name: core.ToolNames.EXIT_PLAN_MODE,
              args: { plan: 'Original plan' },
            },
          ],
        },
      },
    ]),
  );

  try {
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'approve the plan' }],
    });
  } finally {
    hookSpy.mockRestore();
  }

  const calls = vi.mocked(mockClient.requestPermission).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls.at(-1)![0];
}

function enableSessionWorkflowRevisionContext(): void {
  let revision:
    | { planId: string; sourceCallId: string; todoIds: readonly string[] }
    | undefined;
  mockConfig.isSessionWorkflowEnabled = vi.fn().mockReturnValue(true);
  mockConfig.setSessionWorkflowPlanRevision = vi.fn((next) => {
    revision = next;
  });
  mockConfig.clearSessionWorkflowPlanRevision = vi.fn(() => {
    revision = undefined;
  });
  mockConfig.getSessionWorkflowPlanRevision = vi.fn(() => revision);
}

/**
 * Answers hook requests with raw hook outputs by event name, as the hook
 * runner does, and lists the inputs each event was fired with. An output
 * given as a function is computed from the event's input when it fires.
 */
function hookBus(
  outputs: Record<string, object | ((input: unknown) => object)> = {},
) {
  const request = vi.fn(async (req: core.HookExecutionRequest) => {
    const output = outputs[req.eventName];
    return {
      success: true,
      output: (typeof output === 'function' ? output(req.input) : output) ?? {},
    };
  });
  mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
  const calls = (eventName: string) =>
    request.mock.calls
      .map(([req], index) => ({
        input: req.input,
        order: request.mock.invocationCallOrder[index],
        eventName: req.eventName,
      }))
      .filter((call) => call.eventName === eventName);
  return {
    inputs: (eventName: string) => calls(eventName).map((call) => call.input),
    order: (eventName: string) => calls(eventName)[0]?.order,
  };
}

/** A PermissionRequest hook output that allows the call. */
const allowOutput = (decision: object = {}) => ({
  hookSpecificOutput: { decision: { behavior: 'allow', ...decision } },
});

/**
 * Runs this case on ACP's legacy loop: it still depends on that loop, and
 * moves onto the shared loop or is deleted with the legacy code.
 */
function pinLegacyLoop(): void {
  mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(false);
}

/**
 * Has the mocked chat count a user-content push for each send, as LlmChat
 * pushes each request's message into history: the shared loop tells a sent
 * message from an unsent one, and one response from the next, by that count.
 */
function countChatPushes(): void {
  mockChat.getUserContentPushCount = vi.fn(
    () => vi.mocked(mockChat.sendMessageStream).mock.calls.length,
  );
}

/**
 * Has the mocked chat report `tokens` as the last prompt's size once
 * `afterSends` requests went out; the client checks the session token limit
 * against it before each request.
 */
function reportLastPromptTokens(tokens: number, afterSends = 0): void {
  mockChat.getLastPromptTokenCount = vi.fn(() =>
    vi.mocked(mockChat.sendMessageStream).mock.calls.length >= afterSends
      ? tokens
      : 0,
  );
}

/**
 * Has each send of the mocked chat report a compaction, as LlmChat does when
 * it compacts before sending: a COMPRESSED event ahead of the response.
 */
function compressInSend(info: core.ChatCompressionInfo): void {
  mockChat.sendMessageStream = vi
    .fn()
    .mockImplementation(async () =>
      createStreamWithChunks([{ type: core.StreamEventType.COMPRESSED, info }]),
    );
}

/**
 * The case's real client, through which the shared loop runs each round: a
 * case spies on it for what the client does itself.
 */
function sharedLlmClient(): core.LlmClient {
  return currentLlmClient!;
}

/**
 * Has the case's real client make its managed-memory recall and delivery
 * calls on the mocked client, where a case scripts the recall and checks the
 * delivery: on the shared loop the client makes these calls itself.
 */
function routeClientMemoryToMocks(): void {
  for (const name of [
    'activatePreparedMemoryRecallTransition',
    'beginManagedAutoMemoryRecall',
    'consumeManagedAutoMemoryRecall',
    'commitManagedAutoMemoryRecallDelivery',
    'discardManagedAutoMemoryRecallDelivery',
    'resetManagedAutoMemoryAfterCompression',
  ] as const) {
    vi.spyOn(currentLlmClient!, name).mockImplementation(mockLlmClient[name]);
  }
}

export {
  debugLoggerWarnSpy,
  readActualSettingsSnapshot,
  debugLoggerDebugSpy,
  runVisionBridgeSpy,
  bridgeToolResultImagesSpy,
  refreshMemoryAfterManagedWriteSpy,
  refreshMemoryInstructionSpy,
  transcribeVoiceAudioSpy,
  startToolSpanSpy,
  endToolSpanSpy,
  addToolArgumentsAttributesSpy,
  addToolCallResultAttributesSpy,
  logLoopDetectedSpy,
  deleteWorkflowSnapshotSpy,
  listWorkflowSnapshotsSpy,
  agentTelemetry,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
  loopTickResolverDepsSpy,
  structuredErrorCauses,
  runAcpToolBatchSpy,
  chatRecord,
  createEmptyStream,
  setFakeHome,
  createStreamWithChunks,
  createOverLimitUsageSendStream,
  setupVisionRouteOverrideMocks,
  createPreparationResponse,
  createOpenStream,
  createFailingStream,
  expectCompressBeforeSend,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  currentModel,
  currentAuthType,
  goalProposalTurnKey,
  originalServeStamp,
  switchModelSpy,
  getAvailableCommandsSpy,
  approvalModeChangeListener,
  unsubscribeApprovalModeChange,
  mockChatRecordingService,
  mockFileHistoryService,
  mockLlmClient,
  mockMemoryManager,
  mockBackgroundTaskRegistry,
  mockMonitorRegistry,
  mockBackgroundShellRegistry,
  mockToolRegistry,
  mockWorkflowRunRegistry,
  mockGoalRuntime,
  boundGoalHost,
  mockConfirmingTool,
  makeExtension,
  firstSentMessage,
  textParts,
  agentMessageChunks,
  stopHookNotices,
  makeWorkflowApproval,
  channelWorkflowOrigin,
  runExitPlanModeApprovalPrompt,
  enableSessionWorkflowRevisionContext,
  pinLegacyLoop,
  countChatPushes,
  reportLastPromptTokens,
  sharedLlmClient,
  routeClientMemoryToMocks,
  compressInSend,
  hookBus,
  allowOutput,
};

// Module state is isolated per test file; each case still creates a fresh Session.
export function setupSessionTests() {
  beforeEach(() => {
    // Self-hosted CI runners export QWEN_RUNTIME_DIR; it outranks
    // Storage.setRuntimeBaseDir, breaking the runtime-pinning assertions.
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    // Sessions under test are daemon sessions: the sub-session spawner (and
    // with it the create_sub_session tool) is wired only when the daemon's
    // env stamp is present.
    originalServeStamp = process.env['QWEN_CODE_SERVE'];
    process.env['QWEN_CODE_SERVE'] = '1';
    startToolSpanSpy.mockClear();
    endToolSpanSpy.mockClear();
    addToolArgumentsAttributesSpy.mockClear();
    addToolCallResultAttributesSpy.mockClear();
    logLoopDetectedSpy.mockReset();
    deleteWorkflowSnapshotSpy.mockReset();
    deleteWorkflowSnapshotSpy.mockResolvedValue(true);
    listWorkflowSnapshotsSpy.mockReset();
    listWorkflowSnapshotsSpy.mockResolvedValue([]);
    agentTelemetry.getActiveInteractionSpan.mockReset();
    agentTelemetry.addAgentInputMessageAttributes.mockReset();
    agentTelemetry.captures.length = 0;
    runVisionBridgeSpy.mockReset();
    bridgeToolResultImagesSpy.mockReset();
    bridgeToolResultImagesSpy.mockImplementation(
      async ({ responseParts }: { responseParts: Part[] }) => responseParts,
    );
    refreshMemoryAfterManagedWriteSpy.mockReset();
    refreshMemoryAfterManagedWriteSpy.mockResolvedValue(false);
    refreshMemoryInstructionSpy.mockReset();
    refreshMemoryInstructionSpy.mockResolvedValue(undefined);
    transcribeVoiceAudioSpy.mockReset();
    currentModel = 'qwen3-code-plus';
    currentAuthType = AuthType.USE_OPENAI;
    goalProposalTurnKey = undefined;
    switchModelSpy = vi
      .fn()
      .mockImplementation(async (authType: AuthType, modelId: string) => {
        currentAuthType = authType;
        currentModel = modelId;
      });

    const getHistoryMock = vi.fn().mockReturnValue([]);
    // Each case's own client, so a round that sends after its case ended
    // still reaches that case's chat.
    const llmClient: { current?: core.LlmClient } = {};
    let completedToolCallIds: readonly string[] = [];
    mockChat = {
      sendMessageStream: vi.fn(),
      addHistory: vi.fn(),
      getHistory: getHistoryMock,
      setCompletedToolCallIds: vi.fn((ids: readonly string[]) => {
        completedToolCallIds = ids;
      }),
      getCompletedToolCallIds: vi.fn(() => completedToolCallIds),
      // continueLastTurn classifies from a bounded tail; delegate to getHistory
      // so tests that set getHistory drive detection (fixtures are small).
      getHistoryTail: vi.fn(() => getHistoryMock()),
      getHistoryTailShallow: vi.fn(() => getHistoryMock()),
      // Delegate to the LIVE getHistory property: several tests replace
      // `mockChat.getHistory` outright instead of re-mocking getHistoryMock.
      peekLastHistoryEntry: vi.fn(() =>
        (mockChat.getHistory() as Content[]).at(-1),
      ),
      findLastHistoryEntry: vi.fn((predicate: (entry: Content) => boolean) =>
        [...(mockChat.getHistory() as Content[])].reverse().find(predicate),
      ),
      getHistoryShallow: vi.fn().mockReturnValue([]),
      getHistoryToolCallFingerprints: vi
        .fn()
        .mockReturnValue(new Map<string, string>()),
      getLastModelMessageText: vi.fn().mockReturnValue(''),
      setHistory: vi.fn(),
      truncateHistory: vi.fn(),
      stripThoughtsFromHistory: vi.fn(),
      stripOrphanedUserEntriesFromHistory: vi.fn().mockReturnValue([]),
      setTools: vi.fn(),
      getHistoryLength: vi.fn(
        () => (mockChat.getHistory() as Content[]).length,
      ),
      getLastHistoryEntry: vi.fn(() =>
        (mockChat.getHistory() as Content[]).at(-1),
      ),
      getGenerationConfig: vi.fn(),
      getLastPromptTokenCount: vi.fn(),
      getLastRequestMaxOutputTokens: vi.fn(),
      getUserContentPushCount: vi.fn(),
      maybeIncludeSchemaDepthContext: vi.fn(),
    } as unknown as LlmChat;
    mockLlmClient = {
      getChat: vi.fn().mockReturnValue(mockChat),
      getHistoryTail: vi.fn().mockReturnValue([]),
      getHistoryToolCallFingerprints: vi.fn(() =>
        mockChat.getHistoryToolCallFingerprints(),
      ),
      getTrustedUserAnswers: vi.fn().mockReturnValue([]),
      recordTrustedUserAnswers: vi.fn(),
      setHistory: vi.fn((history: Content[]) => mockChat.setHistory(history)),
      stripOrphanedUserEntriesFromHistory: vi.fn(() =>
        mockChat.stripOrphanedUserEntriesFromHistory(),
      ),
      truncateHistory: vi.fn((count: number) =>
        mockChat.truncateHistory(count),
      ),
      isInitialized: vi.fn().mockReturnValue(true),
      refreshStartupContextReminder: vi.fn().mockResolvedValue(undefined),
      refreshSystemInstruction: vi.fn().mockResolvedValue(undefined),
      setTools: vi.fn().mockResolvedValue(undefined),
      tryCompressChat: vi.fn().mockResolvedValue({
        originalTokenCount: 0,
        newTokenCount: 0,
        compressionStatus: core.CompressionStatus.NOOP,
      }),
      activatePreparedMemoryRecallTransition: vi
        .fn()
        .mockResolvedValue(undefined),
      beginManagedAutoMemoryRecall: vi.fn(),
      consumeManagedAutoMemoryRecall: vi.fn().mockResolvedValue(null),
      commitManagedAutoMemoryRecallDelivery: vi.fn(),
      discardManagedAutoMemoryRecallDelivery: vi.fn(),
      finishManagedAutoMemoryRecall: vi.fn(),
      runManagedAutoMemoryBackgroundTasks: vi.fn(),
      consumePendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
      captureCacheSafeParams: vi.fn(),
      recordCompletedToolCall: vi.fn(),
      resetManagedAutoMemoryAfterCompression: vi.fn(),
      // The shared loop admits each prompt and sends each round here; the
      // real client below runs them over `mockChat`, where a case scripts the
      // model.
      admitUserPrompt: vi.fn(
        (...args: Parameters<core.LlmClient['admitUserPrompt']>) =>
          llmClient.current!.admitUserPrompt(...args),
      ),
      sendMessageStream: vi.fn(
        (...args: Parameters<core.LlmClient['sendMessageStream']>) =>
          llmClient.current!.sendMessageStream(...args),
      ),
    };
    mockMemoryManager = {
      scheduleMetadataMigration: vi.fn().mockResolvedValue(undefined),
      scheduleExtract: vi.fn().mockResolvedValue(undefined),
      scheduleDream: vi.fn().mockResolvedValue(undefined),
      resetExhaustedBodyRefsForCurrentTurn: vi.fn(),
      markAllMemoryBodiesEvictedFromHistory: vi.fn(),
      reconcileMemoryBodiesPresentInHistory: vi.fn(),
      restoreMemoryBodiesPresentInHistory: vi.fn(),
    };
    mockBackgroundTaskRegistry = {
      abortAll: vi.fn(),
      setNotificationCallback: vi.fn(),
      setStatusChangeCallback: vi.fn(),
      clearStatusChangeCallback: vi.fn(),
      hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
      hasRunningTasks: vi.fn().mockReturnValue(false),
      listUnfinalizedBackgroundAgentIds: vi.fn().mockReturnValue([]),
      getAll: vi.fn().mockReturnValue([]),
      get: vi.fn().mockImplementation((taskId: string) =>
        (
          mockBackgroundTaskRegistry.getAll() as Array<{
            id: string;
          }>
        ).find((task) => task.id === taskId),
      ),
    };
    mockMonitorRegistry = {
      setStatusChangeCallback: vi.fn(),
      clearStatusChangeCallback: vi.fn(),
      setNotificationCallback: vi.fn(),
      getAll: vi.fn().mockReturnValue([]),
      get: vi.fn().mockImplementation((monitorId: string) =>
        (
          mockMonitorRegistry.getAll() as Array<{
            id: string;
          }>
        ).find((task) => task.id === monitorId),
      ),
    };
    mockBackgroundShellRegistry = {
      setNotificationCallback: vi.fn(),
      setStatusChangeCallback: vi.fn(),
      clearStatusChangeCallback: vi.fn(),
      hasRunningEntries: vi.fn().mockReturnValue(false),
      getAll: vi.fn().mockReturnValue([]),
      get: vi.fn().mockImplementation((shellId: string) =>
        (
          mockBackgroundShellRegistry.getAll() as Array<{
            id: string;
          }>
        ).find((task) => task.id === shellId),
      ),
    };
    mockWorkflowRunRegistry = {
      hasRunningEntries: vi.fn().mockReturnValue(false),
      setCompletionCallback: vi.fn(),
      setStatusChangeCallback: vi.fn(),
      setSnapshotPersistedCallback: vi.fn(),
      clearStatusChangeCallback: vi.fn(),
      setApprovalRequestCallback: vi.fn(),
      resolvePendingApproval: vi.fn().mockResolvedValue(true),
      get: vi.fn().mockReturnValue(undefined),
      getHandle: vi.fn().mockReturnValue(undefined),
      isStarting: vi.fn().mockReturnValue(false),
      listStartingRunIds: vi.fn().mockReturnValue([]),
      removeTerminal: vi.fn().mockReturnValue(false),
      list: vi.fn().mockReturnValue([]),
      abortAll: vi.fn(),
    };
    approvalModeChangeListener = undefined;
    unsubscribeApprovalModeChange = vi.fn();

    mockChatRecordingService = {
      supportsMessageGroupDeletion: vi.fn().mockReturnValue(true),
      deleteMessageGroups: vi.fn(),
      readActiveTranscriptChain: vi.fn().mockResolvedValue([] as ChatRecord[]),
      recordTurnAttempt: vi.fn().mockResolvedValue(undefined),
      recordTurnResult: vi.fn(),
      recordUserMessage: vi.fn(),
      recordTurnStarted: vi.fn(),
      recordCronPrompt: vi.fn(),
      recordGoalRuntimeMessage: vi.fn(),
      recordGoalTurnEnd: vi.fn().mockResolvedValue(undefined),
      recordMidTurnUserMessage: vi.fn(),
      recordUiTelemetryEvent: vi.fn(),
      recordToolResult: vi.fn(),
      recordSlashCommand: vi.fn(),
      recordBackgroundTaskCompleted: vi.fn(),
      recordBackgroundNotificationDelivery: vi.fn(),
      recordNotification: vi.fn(),
      recordNotificationStrict: vi.fn().mockResolvedValue(undefined),
      recordExternalAgentRecordStrict: vi.fn().mockResolvedValue({
        uuid: 'record-1',
        timestamp: '2026-10-06T01:02:03.000Z',
        created: true,
      }),
      findExternalAgentRecord: vi.fn().mockResolvedValue(undefined),
      recordRealtimeConversation: vi.fn().mockResolvedValue(undefined),
      recordFileHistorySnapshot: vi.fn(),
      getRewindTurnIndex: vi.fn((promptId: string) =>
        ['p1', 'p2', 'p3'].indexOf(promptId),
      ),
      getRewindDaemonPromptId: vi.fn(),
      rewindRecording: vi.fn(),
      setSummaryCountChangedCallback: vi.fn(),
      setTitleRecordedCallback: vi.fn(),
      setLastUserPromptRecordedCallback: vi.fn(),
      getBranchCheckpointCursor: vi.fn().mockReturnValue({
        recordId: null,
        activeRecordCount: 0,
        pendingToolCalls: [],
      }),
      recordBranchCheckpointTransaction: vi.fn().mockResolvedValue(undefined),
      flush: vi.fn().mockResolvedValue(undefined),
      recordSessionModel: vi.fn().mockResolvedValue(true),
      recordSessionApprovalMode: vi.fn().mockResolvedValue(true),
      recordAttributionSnapshot: vi.fn(),
    };
    mockGoalRuntime = {
      getSnapshot: vi.fn().mockReturnValue({
        v: 2,
        activity: 'idle',
        goal: null,
      }),
      getRecoveryCause: vi.fn().mockReturnValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      beginTurn: vi.fn(),
      releaseTurn: vi.fn().mockResolvedValue(false),
      markTurnDelivered: vi.fn(),
      permitForTurn: vi.fn(),
      getVerifierFeedback: vi.fn(),
      finishTurn: vi.fn().mockResolvedValue(undefined),
      // Present so settlement branches that pause the goal are assertable;
      // without it a pause throws inside #settleGoalTurn and is swallowed.
      dispatch: vi.fn().mockResolvedValue({
        snapshot: { v: 2, activity: 'idle', goal: null },
      }),
    };
    boundGoalHost = undefined;
    mockFileHistoryService = {
      makeSnapshot: vi.fn().mockResolvedValue(undefined),
      getSnapshots: vi.fn().mockReturnValue([]),
      restoreFromSnapshots: vi.fn(),
      rewind: vi.fn(),
    };

    mockToolRegistry = {
      getAllToolNames: vi.fn().mockReturnValue([]),
      getTool: vi.fn(),
      // The registry resolves an instance, as the real one does; the shared
      // scheduler takes its tool from here.
      ensureTool: vi.fn(async (name: string) => mockToolRegistry.getTool(name)),
      isDeferredAndHidden: vi.fn().mockReturnValue(false),
      registerTool: vi.fn(),
      unregisterTool: vi.fn(),
      registerPermissionDeferredFactory: vi.fn(),
      revealDeferredTool: vi.fn(),
      unrevealDeferredTool: vi.fn(),
      warmAll: vi.fn().mockResolvedValue(undefined),
      getFunctionDeclarationsFiltered: vi.fn((names: string[]) =>
        names.map((name) => ({ name })),
      ),
    };
    const fileService = {
      shouldGitIgnoreFile: vi.fn().mockReturnValue(false),
      shouldIgnoreFile: vi.fn().mockReturnValue(false),
    };

    mockConfig = {
      storage: {
        getRuntimeBaseDir: vi.fn(() => core.Storage.getRuntimeBaseDir()),
        getWorkflowRunsDir: vi.fn(
          () => `${core.Storage.getRuntimeBaseDir()}/workflows/runs`,
        ),
        getWorkflowRunJournalPath: vi.fn(
          (runId: string) =>
            `${core.Storage.getRuntimeBaseDir()}/workflows/runs/${runId}/journal.jsonl`,
        ),
      },
      setApprovalMode: vi.fn(),
      // #buildInitialSystemReminders branches on ApprovalMode.PLAN on every
      // session.prompt(), so the default must be defined. Individual tests
      // that care override via `mockConfig.getApprovalMode = vi.fn()...`.
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getPrePlanMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getPlanExecutionMode: vi.fn().mockReturnValue(undefined),
      getApprovalModeRevision: vi.fn().mockReturnValue(0),
      getShellExecutionConfig: vi.fn().mockReturnValue({
        terminalWidth: 80,
        terminalHeight: 24,
        showColor: false,
      }),
      getTruncateToolOutputThreshold: vi
        .fn()
        .mockReturnValue(Number.POSITIVE_INFINITY),
      onApprovalModeChange: vi.fn(
        (
          listener: (
            mode: ApprovalMode,
            prePlanMode: ApprovalMode | undefined,
          ) => void,
        ) => {
          approvalModeChangeListener = listener;
          return unsubscribeApprovalModeChange;
        },
      ),
      switchModel: switchModelSpy,
      getModel: vi.fn().mockImplementation(() => currentModel),
      getModelRouteIdentity: vi.fn((model?: string) => model ?? currentModel),
      getBaseLlmClient: vi.fn().mockReturnValue({
        resolveForModel: vi.fn(async (model: string) => ({
          contentGenerator: {},
          contentGeneratorConfig: { model },
          model,
        })),
      }),
      getConditionalRulesRegistry: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getSessionSourceType: vi.fn().mockReturnValue(undefined),
      isProvisionalWorkspace: vi.fn().mockReturnValue(false),
      setLiveAppendSystemPrompt: vi.fn(),
      takeActiveTodoReminder: vi.fn().mockReturnValue(undefined),
      getActiveTodoReminder: vi.fn().mockReturnValue(undefined),
      // The restore-ask_user_question prompt path is gated on this flag;
      // the restore describe block overrides to true.
      getRestoreAskUserQuestion: vi.fn().mockReturnValue(false),
      setActiveTodoReminder: vi.fn(),
      startActiveTodoWorkChain: vi.fn(),
      startAutomaticActiveTodoWorkChain: vi.fn(),
      endAutomaticActiveTodoWorkChain: vi.fn(),
      getActiveTodoWorkChainOwner: vi.fn((promptId: string) => promptId),
      getActiveTodoPlanWriterOwner: vi.fn().mockReturnValue(undefined),
      assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
      getWorkingDir: vi.fn().mockReturnValue(process.cwd()),
      getProjectRoot: vi.fn().mockReturnValue('/repo'),
      // Folder trust gates the project `.qwen/loop.md`; default trusted (the
      // production default). Untrusted-folder tests override to false.
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getTelemetryLogPromptsEnabled: vi.fn().mockReturnValue(false),
      getUsageStatisticsEnabled: vi.fn().mockReturnValue(false),
      getContentGeneratorConfig: vi.fn().mockReturnValue(undefined),
      getChatRecordingService: vi
        .fn()
        .mockReturnValue(mockChatRecordingService),
      getManagedRuntimeOutcomes: vi.fn().mockReturnValue(undefined),
      getSessionService: vi.fn().mockReturnValue({
        setSessionPrBoundCallback: vi.fn(),
        setSessionGoalChangedCallback: vi.fn(),
      }),
      getToolRegistry: vi.fn().mockReturnValue(mockToolRegistry),
      getDisabledTools: vi.fn().mockReturnValue(new Set<string>()),
      getPermissionManager: vi.fn().mockReturnValue(null),
      isTodoWriteEnabled: vi.fn().mockReturnValue(false),
      getToolInvocationGuard: vi.fn().mockReturnValue(undefined),
      getFileService: vi.fn().mockReturnValue(fileService),
      getFileFilteringRespectGitIgnore: vi.fn().mockReturnValue(true),
      getFileFilteringOptions: vi.fn().mockReturnValue({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getWorkspaceContext: vi.fn().mockReturnValue({
        isPathWithinWorkspace: vi.fn().mockReturnValue(true),
      }),
      getEnableRecursiveFileSearch: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue(process.cwd()),
      getDebugMode: vi.fn().mockReturnValue(false),
      getAuthType: vi.fn().mockImplementation(() => currentAuthType),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      reloadModelProvidersConfig: vi.fn(),
      setImageModel: vi.fn(),
      isCronEnabled: vi.fn().mockReturnValue(false),
      getSessionTokenLimit: vi.fn().mockReturnValue(0),
      getStopHookBlockingCap: vi.fn().mockReturnValue(8),
      // Mimics the resolved Config getter: always a number (Infinity is no
      // cap). The daemon-cap tests override this with a small value.
      getMaxToolCallsPerTurn: vi.fn().mockReturnValue(Number.POSITIVE_INFINITY),
      getLlmClient: vi.fn().mockReturnValue(mockLlmClient),
      getManagedAutoMemoryEnabled: vi.fn().mockReturnValue(true),
      getMemoryManager: vi.fn().mockReturnValue(mockMemoryManager),
      getGoalRuntime: vi.fn().mockReturnValue(mockGoalRuntime),
      getGoalRuntimeReady: vi.fn().mockResolvedValue(mockGoalRuntime),
      takePendingGoalProposal: vi.fn(),
      getGoalProposalHostSupported: vi.fn().mockReturnValue(false),
      setGoalProposalTurnKey: vi.fn((turnKey: string | undefined) => {
        if (goalProposalTurnKey === turnKey) return false;
        goalProposalTurnKey = turnKey;
        return true;
      }),
      getGoalRuntimePrepared: vi.fn().mockResolvedValue(mockGoalRuntime),
      bindGoalTurnHost: vi.fn().mockImplementation((host) => {
        boundGoalHost = host;
        return () => {
          if (boundGoalHost === host) boundGoalHost = undefined;
        };
      }),
      getBackgroundTaskRegistry: vi
        .fn()
        .mockReturnValue(mockBackgroundTaskRegistry),
      getBackgroundShellRegistry: vi
        .fn()
        .mockReturnValue(mockBackgroundShellRegistry),
      getMonitorRegistry: vi.fn().mockReturnValue(mockMonitorRegistry),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(mockWorkflowRunRegistry),
      getFileHistoryService: vi.fn().mockReturnValue(mockFileHistoryService),
      getFileReadCache: vi.fn().mockReturnValue({ clear: vi.fn() }),
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      isSkillEnabled: vi.fn(
        (skill: { name: string }) =>
          !mockConfig.getDisabledSkillNames().has(skill.name.toLowerCase()),
      ),
      setSubSessionSpawner: vi.fn(),
      setSubSessionQuerier: vi.fn(),
      getSubSessionQuerier: vi.fn(),
      getSubSessionSpawner: vi.fn(),
      setCurrentSessionScheduledTaskCreator: vi.fn(),
      getCurrentSessionScheduledTaskCreator: vi.fn(),
      getExtensions: vi.fn().mockReturnValue([]),
      // Threaded into resolveDeferredToolCall so the ACP bridge applies the
      // same depth-gated AgentTool re-admission as the terminal scheduler.
      getMaxSubagentDepth: vi.fn().mockReturnValue(5),
      // Keep the production loop defaults when teardown restores mocks.
      isUnifiedAgentLoopEnabled: vi.fn(() => true),
      isEventBusAgentLoopEnabled: vi.fn(() => true),
      // Read by the real LlmClient; each reads as an unset setting.
      applyReasoningOverrides: vi.fn(),
      getAdvisorModel: vi.fn(),
      getArenaAgentClient: vi.fn(),
      getArenaManager: vi.fn(),
      getAutoSkillEnabled: vi.fn(),
      getClearContextOnIdle: vi.fn(),
      getCliVersion: vi.fn(),
      getCwd: vi.fn(),
      getDebugLogger: vi.fn().mockReturnValue({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
      getDisableAllHooks: vi.fn(),
      getEffectiveInputModalities: vi.fn(),
      getExecutionEnvironment: vi.fn(),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(true),
      getHookSystem: vi.fn(),
      getIdeMode: vi.fn(),
      getInputFormat: vi.fn(),
      getMaxSessionTurns: vi.fn(),
      getMessageBus: vi.fn(),
      getOutputStyle: vi.fn(),
      getProjectMemoryOwner: vi.fn(),
      getSdkMode: vi.fn(),
      getShellExecutionSandbox: vi.fn(),
      getSkillManager: vi.fn(),
      getSkipNextSpeakerCheck: vi.fn(),
      getSkipStartupContext: vi.fn(),
      getSystemPrompt: vi.fn(),
      getToolMode: vi.fn(),
      getTurnBudget: vi.fn(),
      hasHooksForEvent: vi.fn(),
      isInteractive: vi.fn(),
      isManagedMemoryAvailable: vi.fn(),
      isOmniEnabled: vi.fn(),
      isSessionAgentSession: vi.fn(),
      isWorkflowsEnabled: vi.fn(),
      prepareMemoryRecallTransition: vi.fn(),
      prepareWorkflowMode: vi.fn(),
      resetWorkflowModeContext: vi.fn(),
    } as unknown as Config;
    llmClient.current = new core.LlmClient(mockConfig);
    llmClient.current['chat'] = mockChat;
    currentLlmClient = llmClient.current;
    runAcpToolBatchSpy.mockReset().mockImplementation(actualToolBatch.run!);

    mockClient = {
      sessionUpdate: vi.fn().mockResolvedValue(undefined),
      requestPermission: vi.fn().mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
      unstable_createElicitation: vi.fn().mockResolvedValue({
        action: 'decline',
      }),
      extMethod: vi
        .fn()
        .mockImplementation(async (method: string) =>
          method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD
            ? { claimed: true, hasQueuedPrompt: false }
            : { messages: [], hasQueuedPrompt: false },
        ),
      extNotification: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionTestClient;

    mockSettings = {
      merged: {},
      isTrusted: false,
      user: { settings: {}, originalSettings: {} },
      workspace: { settings: {}, originalSettings: {} },
      recomputeMerged: vi.fn(),
      forScope: vi.fn((scope: SettingScope) =>
        scope === SettingScope.Workspace
          ? mockSettings.workspace
          : scope === SettingScope.User
            ? mockSettings.user
            : { settings: {}, originalSettings: {} },
      ),
      setValue: vi.fn(),
      reloadScopeFromDisk: vi.fn(),
      reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
    } as unknown as LoadedSettings;

    getAvailableCommandsSpy = vi.mocked(nonInteractiveCliCommands)
      .getAvailableCommands as unknown as ReturnType<typeof vi.fn>;
    getAvailableCommandsSpy.mockResolvedValue([]);

    session = new Session(
      'test-session-id',
      mockConfig,
      mockClient,
      mockSettings,
    );
  });

  afterEach(() => {
    session?.dispose();
    if (originalServeStamp === undefined) {
      delete process.env['QWEN_CODE_SERVE'];
    } else {
      process.env['QWEN_CODE_SERVE'] = originalServeStamp;
    }
    vi.unstubAllEnvs();
    // Reset global runtime base dir state to prevent state leakage between tests
    core.Storage.setRuntimeBaseDir(null);
    // Clear session reference to allow garbage collection
    session = undefined as unknown as Session;
    mockChat = undefined as unknown as LlmChat;
    mockConfig = undefined as unknown as Config;
    mockClient = undefined as unknown as SessionTestClient;
    mockSettings = undefined as unknown as LoadedSettings;
    mockLlmClient = undefined as unknown as typeof mockLlmClient;
    currentLlmClient = undefined;
    mockMemoryManager = undefined as unknown as typeof mockMemoryManager;
    mockToolRegistry = undefined as unknown as typeof mockToolRegistry;
    vi.restoreAllMocks();
    vi.clearAllTimers();
  });
}

export function setTestSession(value: typeof session) {
  session = value;
}

export function setTestModel(value: typeof currentModel) {
  currentModel = value;
}

export function setTestAuthType(value: typeof currentAuthType) {
  currentAuthType = value;
}
